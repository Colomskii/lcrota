export const safeId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const stringField = value => typeof value === "string" ? value : "";
export function settings() {
  try {
    const url = new URL(process.env.PASSKEY_ORIGIN || "");
    if (url.origin !== process.env.PASSKEY_ORIGIN || url.username || url.password ||
        (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost"))) return null;
    const allowed = new Set((process.env.PASSKEY_ALLOWED_UIDS || "").split(",").map(s => s.trim()).filter(safeId));
    const all = process.env.PASSKEY_ALLOWED_UIDS?.trim() === "*";
    if ((!all && !allowed.size) || !process.env.FIREBASE_SERVICE_ACCOUNT_JSON) return null;
    return { origin: url.origin, rpID: url.hostname, allowed, all };
  } catch { return null; }
}
function roleAllowed(role) { return role === "staff" || role === "senior"; }

// Check the Auth record AND the server-managed employee record. A client-editable
// password gate on its own is not sufficient to authorize issuing a custom token.
export async function eligible(svc, cfg, uid, report = () => {}) {
  const reject = reason => { report(reason); return null; };
  if (!safeId(uid) || (!cfg.all && !cfg.allowed.has(uid))) return reject("This account is outside the configured passkey rollout. Ask the site administrator to check PASSKEY_ALLOWED_UIDS.");
  const [user, profileSnap] = await Promise.all([
    svc.auth.getUser(uid).catch(e => e.code === "auth/user-not-found" ? null : Promise.reject(e)),
    svc.db.collection("users").doc(uid).get(),
  ]);
  if (user?.multiFactor?.enrolledFactors?.length) return reject("This account uses Firebase multi-factor authentication. Continue using your normal sign-in.");
  if (!user || user.disabled || !user.email ||
      !user.providerData?.some(p => p.providerId === "password")) return reject("An enabled Firebase account with password sign-in is required.");
  const email = user.email.toLowerCase();
  const p = profileSnap.data() || {};
  const admin = email === "editor@longcroft.local";
  const dev = email === "developer@longcroft.internal";
  const viewer = email === "viewer@longcroft.local";
  if (admin || dev || viewer) {
    if ((p.accountEnabled ?? true) !== true || (p.mustChangePassword ?? false) !== false ||
        (p.adminResetInProgress ?? false) !== false) return reject("Account access is paused or a password reset is pending.");
    if (dev && uid !== process.env.LONGCROFT_DEVELOPER_UID?.trim()) return reject("The Developer account does not match the configured Developer UID. Check the UID against the manager-link rules.");
    if (dev && (p.username !== "developer" ||
        p.role !== "admin" || p.accountEnabled !== true)) return reject("Check the Developer profile username, admin role and enabled status.");
    if (admin && (p.role ?? "admin") !== "admin") return reject("The manager account profile has an unexpected role. Check its admin role.");
    if (viewer && !["viewer","staff"].includes(p.role ?? "viewer")) return null;
    const cutoff = p.adminSessionNotBefore ?? 0;
    if (!Number.isSafeInteger(cutoff) || cutoff < 0 || cutoff > Math.floor(Date.now()/1000)) return reject("The administrator session cutoff is invalid or still pending. Sign in again after the reset completes.");
    const kind = admin ? "manager" : dev ? "developer" : "viewer";
    return { uid, email, kind, role: viewer ? "viewer" : "admin", employeeId: "",
      username: admin ? "admin" : dev ? "developer" : "user",
      name: admin ? "Longcroft Admin" : dev ? "Longcroft Developer" : "Longcroft Viewer",
      cutoff, passwordChangedAt: stringField(p.passwordChangedAt),
      passwordResetAt: stringField(p.passwordResetAt), validAfter: user.tokensValidAfterTime || "" };
  }
  if (!profileSnap.exists || !email.endsWith("@longcroft.internal")) return null;
  if (!roleAllowed(p.role) || p.accountEnabled !== true || p.mustChangePassword !== false ||
      !safeId(p.employeeId) || typeof p.username !== "string" || !p.username ||
      user.email.toLowerCase() !== p.username.toLowerCase() + "@longcroft.internal") return null;
  const emp = await svc.db.collection("employees").doc(p.employeeId).get();
  if (!emp.exists) return null;
  const e = emp.data();
  if (e.authUid !== uid || e.accountRole !== p.role || e.accountEnabled !== true ||
      e.mustChangePassword !== false || e.archived === true || e.active === false ||
      stringField(e.passwordChangedAt) !== stringField(p.passwordChangedAt)) return null;
  // Bind registered credentials to the last completed password change, reset,
  // current role, employee link and Firebase token-revocation epoch.
  return {
    uid, email, kind: "employee", cutoff: 0, username: p.username, name: p.displayName || p.username,
    employeeId: p.employeeId, role: p.role,
    passwordChangedAt: stringField(e.passwordChangedAt),
    passwordResetAt: stringField(p.passwordResetAt),
    validAfter: user.tokensValidAfterTime || "",
  };
}

export function bindingMatches(key, state, cfg) {
  return key && state && key.rpID === cfg.rpID && key.origin === cfg.origin &&
    (key.kind ?? "employee") === state.kind && (key.cutoff ?? 0) === state.cutoff &&
    (key.email ?? state.email) === state.email && key.employeeId === state.employeeId && key.role === state.role &&
    key.passwordChangedAt === state.passwordChangedAt &&
    key.passwordResetAt === state.passwordResetAt && key.validAfter === state.validAfter;
}
export async function currentPasskey(svc, cfg, decoded, state) {
  if (!state || decoded.lcPasskey !== true || !/^[a-f0-9]{64}$/.test(decoded.lcPasskeyId || "") ||
      !decoded.lcPasskeyGeneration || decoded.lcPasskeyOrigin !== cfg.origin ||
      decoded.email?.toLowerCase() !== state.email || !(decoded.auth_time >= state.cutoff)) return false;
  const key = (await svc.db.collection("passkeyAccounts").doc(state.uid).get()).data()?.credentials?.[decoded.lcPasskeyId];
  return bindingMatches(key, state, cfg) && key.generation === decoded.lcPasskeyGeneration;
}
export async function validAccountSession(svc, decoded) {
  if (decoded.firebase?.sign_in_provider !== "custom") return true;
  const cfg = settings();
  return !!cfg && await currentPasskey(svc, cfg, decoded, await eligible(svc, cfg, decoded.uid));
}
