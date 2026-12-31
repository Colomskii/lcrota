import { validAccountSession } from "../lib/passkey-session.mjs";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

// -----------------------------------------------------------------------------
// Firebase Admin initialisation
// -----------------------------------------------------------------------------

const rawServiceAccount = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;

if (!rawServiceAccount) {
  throw new Error(
    "FIREBASE_SERVICE_ACCOUNT_JSON is not available to the Netlify function."
  );
}

if (getApps().length === 0) {
  initializeApp({
    credential: cert(JSON.parse(rawServiceAccount)),
  });
}

const auth = getAuth();
const db = getFirestore();

// -----------------------------------------------------------------------------
// Helpers
// -----------------------------------------------------------------------------

function cleanUsername(value) {
  return String(value || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, "")
    .replace(/[^a-z0-9._-]/g, "");
}

function validRole(role) {
  return role === "staff" || role === "senior";
}

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
    },
  });
}

async function getAuthenticatedCaller(request) {
  const authorization = request.headers.get("authorization") || "";

  if (!authorization.startsWith("Bearer ")) {
    const error = new Error("Missing authentication token.");
    error.statusCode = 401;
    throw error;
  }

  const token = authorization.slice(7);

  try {
    const decoded = await auth.verifyIdToken(token, true);
    if (!await validAccountSession({ auth, db }, decoded)) throw new Error("Expired passkey");
    return decoded;
  } catch {
    throw Object.assign(new Error("Your session is no longer valid. Please sign in again."), { statusCode: 401 });
  }
}

// -----------------------------------------------------------------------------
// Verify that the caller is the Longcroft administrator
// -----------------------------------------------------------------------------

async function requireAdmin(request) {
  const decoded = await getAuthenticatedCaller(request);

  // Preserve access for the original shared administrator account.
  const legacyAdmin = decoded.email === "editor@longcroft.local";

  if (legacyAdmin) {
    const profile = (await db.collection("users").doc(decoded.uid).get()).data() || {};
    if (profile.mustChangePassword || profile.adminResetInProgress || profile.accountEnabled === false || decoded.auth_time < (profile.adminSessionNotBefore || 0)) {
      throw Object.assign(new Error("Sign in again or complete your password change."), { statusCode: 403 });
    }
    return decoded;
  }

  const callerSnapshot = await db
    .collection("users")
    .doc(decoded.uid)
    .get();

  const callerProfile = callerSnapshot.exists
    ? callerSnapshot.data()
    : null;

  if (!callerProfile || callerProfile.role !== "admin" || callerProfile.accountEnabled === false || callerProfile.mustChangePassword === true) {
    const error = new Error("Administrator access is required.");
    error.statusCode = 403;
    throw error;
  }

  return decoded;
}

// -----------------------------------------------------------------------------
// Mark an individual user's temporary-password requirement as complete.
//
// This is intentionally handled server-side because normal Staff/Senior
// accounts must not be granted direct write access to the private /employees
// collection merely to update the Employee Register status badge.
// -----------------------------------------------------------------------------

async function completeOwnPasswordChange(request) {
  const decoded = await getAuthenticatedCaller(request);

  // The legacy shared accounts do not participate in the individual employee
  // account/password-change system.
  if (
    decoded.email === "editor@longcroft.local" ||
    decoded.email === "viewer@longcroft.local"
  ) {
    const error = new Error(
      "Password-change completion is only available for individual accounts."
    );
    error.statusCode = 403;
    throw error;
  }

  const userRef = db
    .collection("users")
    .doc(decoded.uid);

  const userSnapshot = await userRef.get();

  if (!userSnapshot.exists) {
    const error = new Error("User profile not found.");
    error.statusCode = 404;
    throw error;
  }

  const userProfile = userSnapshot.data();

  if (!userProfile.employeeId) {
    const error = new Error(
      "This account is not linked to an employee."
    );
    error.statusCode = 400;
    throw error;
  }

  if (userProfile.accountEnabled === false) {
    const error = new Error("This account is disabled.");
    error.statusCode = 403;
    throw error;
  }

  const employeeRef = db
    .collection("employees")
    .doc(userProfile.employeeId);

  const employeeSnapshot = await employeeRef.get();

  if (!employeeSnapshot.exists) {
    const error = new Error(
      "Linked employee record not found."
    );
    error.statusCode = 404;
    throw error;
  }

  const employee = employeeSnapshot.data();

  // Defensive check: if the employee record has an authUid, it must belong
  // to the currently authenticated user.
  if (
    employee.authUid &&
    employee.authUid !== decoded.uid
  ) {
    const error = new Error(
      "The linked employee account does not match the authenticated user."
    );
    error.statusCode = 403;
    throw error;
  }

  const now = new Date().toISOString();

  const batch = db.batch();

  batch.set(
    userRef,
    {
      mustChangePassword: false,
      passwordChangedAt: now,
      updatedAt: now,
    },
    {
      merge: true,
    }
  );

  batch.set(
    employeeRef,
    {
      mustChangePassword: false,
      passwordChangedAt: now,
      accountUpdatedAt: now,
    },
    {
      merge: true,
    }
  );

  await batch.commit();

  return {
    ok: true,
    action: "completePasswordChange",
    mustChangePassword: false,
  };
}

// -----------------------------------------------------------------------------
// Netlify Function
// -----------------------------------------------------------------------------

const LEGACY_ADMIN_EMAIL = "editor@longcroft.local";
const DEVELOPER_EMAIL = "developer@longcroft.internal";

function accountError(message, statusCode) {
  return Object.assign(new Error(message), { statusCode });
}

// Bind the privileged operation to the unique Firebase Auth identity for the
// existing Developer login, not merely the shared admin role or a body field.
async function requireDeveloper(request) {
  const caller = await getAuthenticatedCaller(request);
  if (caller.email !== DEVELOPER_EMAIL) {
    throw accountError("Developer access is required.", 403);
  }
  const developer = await auth.getUserByEmail(DEVELOPER_EMAIL);
  const profile = (await db.collection("users").doc(caller.uid).get()).data();
  if (caller.uid !== developer.uid || developer.disabled ||
      profile?.username !== "developer" || profile.role !== "admin" ||
      profile.accountEnabled !== true || profile.mustChangePassword === true) {
    throw accountError("Developer access is required.", 403);
  }
  return caller;
}

function adminPasswordAudit(caller, targetUid, action, mustChangePassword) {
  return {
    actorUid: caller.uid,
    actorEmail: caller.email || "",
    actorRole: "admin",
    action,
    targetPath: `users/${targetUid}`,
    category: "account",
    before: null,
    after: { mustChangePassword },
    createdAt: FieldValue.serverTimestamp(),
  };
}

function sessionCutoff() {
  // auth_time has whole-second resolution. Exclude sessions created during the
  // same second as revocation, even if this briefly requires a fresh login.
  return Math.floor(Date.now() / 1000) + 1;
}

async function resetLegacyAdminPassword(request, body) {
  const caller = await requireDeveloper(request);
  const password = typeof body.temporaryPassword === "string" ? body.temporaryPassword : "";
  if (password.length < 12) throw accountError("Temporary password must be at least 12 characters.", 400);
  const target = await auth.getUserByEmail(LEGACY_ADMIN_EMAIL);
  const ref = db.collection("users").doc(target.uid);
  // Fail closed before touching Auth. If a later operation fails, Developer can
  // retry the reset. Existing Admin sessions cannot clear this lock themselves.
  await ref.set({ role: "admin", username: "admin", mustChangePassword: true,
    adminResetInProgress: true, adminSessionNotBefore: sessionCutoff(),
    passwordResetAt: new Date().toISOString() }, { merge: true });
  await auth.updateUser(target.uid, { password });
  await auth.revokeRefreshTokens(target.uid);
  const batch = db.batch();
  batch.set(ref, { adminResetInProgress: false, adminSessionNotBefore: sessionCutoff(),
    mustChangePassword: true }, { merge: true });
  batch.set(db.collection("auditLogs").doc(), adminPasswordAudit(caller, target.uid,
    "resetLegacyAdminPassword", true));
  await batch.commit();
  return { ok: true, mustChangePassword: true };
}

async function changeLegacyAdminPassword(request, body) {
  const caller = await getAuthenticatedCaller(request);
  if (caller.email !== LEGACY_ADMIN_EMAIL) throw accountError("Admin access is required.", 403);
  const password = typeof body.newPassword === "string" ? body.newPassword : "";
  if (password.length < 12) throw accountError("New password must be at least 12 characters.", 400);
  const ref = db.collection("users").doc(caller.uid);
  // Serialize completion requests and lock database access until the new
  // password, session revocation and audit entry have all been committed.
  await db.runTransaction(async (transaction) => {
    const profile = (await transaction.get(ref)).data();
    if (profile?.mustChangePassword !== true || profile.adminResetInProgress === true ||
        profile.accountEnabled === false || caller.auth_time < (profile.adminSessionNotBefore || 0)) {
      throw accountError("Sign in with the temporary Admin password first.", 403);
    }
    transaction.set(ref, { adminResetInProgress: true, adminSessionNotBefore: sessionCutoff() }, { merge: true });
  });
  await auth.updateUser(caller.uid, { password });
  await auth.revokeRefreshTokens(caller.uid);
  const batch = db.batch();
  batch.set(ref, { mustChangePassword: false, adminResetInProgress: false,
    adminSessionNotBefore: sessionCutoff(), passwordChangedAt: new Date().toISOString() }, { merge: true });
  batch.set(db.collection("auditLogs").doc(), adminPasswordAudit(caller, caller.uid,
    "changeLegacyAdminPassword", false));
  await batch.commit();
  return { ok: true, mustChangePassword: false };
}

export default async (request) => {
  if (request.method !== "POST") {
    return jsonResponse(
      {
        error: "POST required.",
      },
      405
    );
  }

  try {
    let body;

    try {
      body = await request.json();
    } catch {
      return jsonResponse(
        {
          error: "Invalid JSON request body.",
        },
        400
      );
    }

    const { action } = body;

    // =========================================================================
    // COMPLETE OWN PASSWORD CHANGE
    //
    // This action is intentionally available to the authenticated individual
    // user. It does NOT provide general Employee Register access.
    // =========================================================================

    if (action === "completePasswordChange") {
      const result =
        await completeOwnPasswordChange(request);

      return jsonResponse(result);
    }

    if (action === "resetLegacyAdminPassword") return jsonResponse(await resetLegacyAdminPassword(request, body));
    if (action === "changeLegacyAdminPassword") return jsonResponse(await changeLegacyAdminPassword(request, body));

    // Every remaining action is an administrator operation.
    const caller = await requireAdmin(request);

    const { employeeId } = body;

    if (!employeeId) {
      return jsonResponse(
        {
          error: "Employee ID is required.",
        },
        400
      );
    }

    const employeeRef = db
      .collection("employees")
      .doc(employeeId);

    const employeeSnapshot = await employeeRef.get();

    if (!employeeSnapshot.exists) {
      return jsonResponse(
        {
          error: "Employee not found.",
        },
        404
      );
    }

    const employee = employeeSnapshot.data();

    const now = new Date().toISOString();

    // =========================================================================
    // CREATE ACCOUNT
    // =========================================================================

    if (action === "create") {
      const username = cleanUsername(body.username);
      const role = body.role;
      const temporaryPassword = String(
        body.temporaryPassword || ""
      );

      if (["admin", "user", "developer"].includes(username)) {
        return jsonResponse({ error: "This username is reserved for a system account." }, 409);
      }

      if (username.length < 3) {
        return jsonResponse(
          {
            error: "Username must be at least 3 characters.",
          },
          400
        );
      }

      if (!validRole(role)) {
        return jsonResponse(
          {
            error: "Role must be either staff or senior.",
          },
          400
        );
      }

      if (temporaryPassword.length < 8) {
        return jsonResponse(
          {
            error:
              "Temporary password must be at least 8 characters.",
          },
          400
        );
      }

      if (employee.authUid) {
        return jsonResponse(
          {
            error:
              "This employee already has a login account.",
          },
          409
        );
      }

      const usernameRef = db
        .collection("usernames")
        .doc(username);

      const existingUsername = await usernameRef.get();

      if (existingUsername.exists) {
        return jsonResponse(
          {
            error: "That username is already in use.",
          },
          409
        );
      }

      const email = `${username}@longcroft.internal`;

      let createdUser;

      try {
        createdUser = await auth.createUser({
          email,
          password: temporaryPassword,
          displayName:
            employee.displayName || username,
          disabled: false,
        });
      } catch (error) {
        console.error(
          "Firebase Auth createUser failed:",
          error
        );

        if (
          error.code === "auth/email-already-exists"
        ) {
          return jsonResponse(
            {
              error: "That username is already in use.",
            },
            409
          );
        }

        throw error;
      }

      try {
        await db.runTransaction(
          async (transaction) => {
            const transactionUsernameSnapshot =
              await transaction.get(usernameRef);

            if (
              transactionUsernameSnapshot.exists
            ) {
              throw new Error(
                "That username is already in use."
              );
            }

            const userRef = db
              .collection("users")
              .doc(createdUser.uid);

            transaction.set(usernameRef, {
              uid: createdUser.uid,
              employeeId,
              createdAt: now,
            });

            transaction.set(userRef, {
              employeeId,
              username,
              displayName:
                employee.displayName || "",
              role,
              accountEnabled: true,
              mustChangePassword: true,
              createdAt: now,
              createdBy:
                caller.email || caller.uid,
              updatedAt: now,
            });

            transaction.set(
              employeeRef,
              {
                authUid: createdUser.uid,
                username,
                accountRole: role,
                accountEnabled: true,
                mustChangePassword: true,
                accountUpdatedAt: now,
              },
              {
                merge: true,
              }
            );
          }
        );
      } catch (error) {
        try {
          await auth.deleteUser(
            createdUser.uid
          );
        } catch (rollbackError) {
          console.error(
            "Failed to roll back Firebase Auth user:",
            rollbackError
          );
        }

        throw error;
      }

      return jsonResponse({
        ok: true,
        action: "create",
        uid: createdUser.uid,
        username,
        role,
        accountEnabled: true,
        mustChangePassword: true,
      });
    }

    // Every action below here requires an existing linked account.

    if (!employee.authUid) {
      return jsonResponse(
        {
          error:
            "This employee does not have a login account.",
        },
        400
      );
    }

    const linkedAuth = await auth.getUser(employee.authUid);
    const linkedProfile = (await db.collection("users").doc(employee.authUid).get()).data();
    if (!linkedAuth.email?.endsWith("@longcroft.internal") || !validRole(linkedProfile?.role) || linkedProfile.employeeId !== employeeId) {
      return jsonResponse({ error: "Protected or mismatched account. This operation is not permitted." }, 403);
    }

    // =========================================================================
    // RESET PASSWORD
    // =========================================================================

    if (action === "resetPassword") {
      const temporaryPassword = String(
        body.temporaryPassword || ""
      );

      if (temporaryPassword.length < 8) {
        return jsonResponse(
          {
            error:
              "Temporary password must be at least 8 characters.",
          },
          400
        );
      }

      await auth.updateUser(
        employee.authUid,
        {
          password: temporaryPassword,
        }
      );

      const userRef = db
        .collection("users")
        .doc(employee.authUid);

      await Promise.all([
        userRef.set(
          {
            mustChangePassword: true,
            passwordResetAt: now,
            updatedAt: now,
            updatedBy:
              caller.email || caller.uid,
          },
          {
            merge: true,
          }
        ),

        employeeRef.set(
          {
            mustChangePassword: true,
            accountUpdatedAt: now,
          },
          {
            merge: true,
          }
        ),
      ]);

      return jsonResponse({
        ok: true,
        action: "resetPassword",
        mustChangePassword: true,
      });
    }

    // =========================================================================
    // UPDATE ACCESS
    // =========================================================================

    if (action === "updateAccess") {
      const role = body.role;

      const accountEnabled =
        body.accountEnabled !== false;

      if (!validRole(role)) {
        return jsonResponse(
          {
            error:
              "Role must be either staff or senior.",
          },
          400
        );
      }

      await auth.updateUser(
        employee.authUid,
        {
          disabled: !accountEnabled,
        }
      );

      const userRef = db
        .collection("users")
        .doc(employee.authUid);

      await Promise.all([
        userRef.set(
          {
            role,
            accountEnabled,
            updatedAt: now,
            updatedBy:
              caller.email || caller.uid,
          },
          {
            merge: true,
          }
        ),

        employeeRef.set(
          {
            accountRole: role,
            accountEnabled,
            accountUpdatedAt: now,
          },
          {
            merge: true,
          }
        ),
      ]);

      return jsonResponse({
        ok: true,
        action: "updateAccess",
        role,
        accountEnabled,
      });
    }

    // =========================================================================
    // UNKNOWN ACTION
    // =========================================================================

    return jsonResponse(
      {
        error: "Unknown account action.",
      },
      400
    );
  } catch (error) {
    console.error(
      "employee-account function error:",
      error
    );

    return jsonResponse(
      {
        error:
          error?.message ||
          "Account operation failed.",
      },
      error?.statusCode || 500
    );
  }
};


