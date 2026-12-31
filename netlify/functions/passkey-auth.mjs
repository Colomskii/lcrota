import { safeId, settings, eligible, bindingMatches, currentPasskey } from "../lib/passkey-session.mjs";
// Optional WebAuthn passkey sign-in. No password login changes or client database writes.
import { createHash, randomBytes } from "node:crypto";
import { initializeApp, cert, getApps } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import {
  generateRegistrationOptions, verifyRegistrationResponse,
  generateAuthenticationOptions, verifyAuthenticationResponse,
} from "@simplewebauthn/server";

const ACCOUNTS = "passkeyAccounts";
const CHALLENGES = "passkeyChallenges";
const RATE = "passkeyRateLimits";
const CHALLENGE_MS = 120_000;
const RECENT_PASSWORD_SECONDS = 300;
const MAX_KEYS = 8;
const hash = value => createHash("sha256").update(value).digest("hex");
const encoded = value => Buffer.from(value).toString("base64url");
const publicKeyId = value => typeof value === "string" && /^[A-Za-z0-9_-]{1,2048}$/.test(value);
const fail = (message, status = 400) => { throw Object.assign(new Error(message), { status }); };
const generic = () => fail("Passkey sign-in was unsuccessful. Please use your password.", 401);

function services() {
  // Named app avoids inheriting Firebase settings from any unrelated function.
  const appName = "longcroft-passkeys";
  const app = getApps().find(a => a.name === appName) ||
    initializeApp({ credential: cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON)) }, appName);
  return { auth: getAuth(app), db: getFirestore(app) };
}
function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" },
  });
}

async function caller(req, svc, cfg, recent = false) {
  const token = req.headers.get("authorization")?.match(/^Bearer (\S+)$/i)?.[1];
  if (!token) fail("Sign in with your password first.", 401);
  let decoded;
  try { decoded = await svc.auth.verifyIdToken(token, true); }
  catch { fail("Your session has expired. Please sign in again.", 401); }
  let reason = "";
  const state = await eligible(svc, cfg, decoded.uid, message => { reason = message; });
  if (!state) fail(reason || "Passkeys are not enabled for this account, or its password/access status needs attention.", 403);
  if (decoded.email?.toLowerCase() !== state.email || !(decoded.auth_time >= state.cutoff))
    fail("Sign in again with your current password.", 401);
  if (decoded.firebase?.sign_in_provider === "custom" &&
      !await currentPasskey(svc, cfg, decoded, state)) fail("Passkey session expired.", 401);
  const age = Math.floor(Date.now() / 1000) - Number(decoded.auth_time);
  if (recent && (decoded.firebase?.sign_in_provider !== "password" ||
      !Number.isFinite(age) || age < -5 || age > RECENT_PASSWORD_SECONDS)) {
    fail("Sign out and sign in with your password, then try again within five minutes.", 403);
  }
  return state;
}

async function rateLimit(svc, cfg, ip) {
  // Netlify supplies context.ip. Never trust a client-supplied IP header.
  const window = Math.floor(Date.now() / 300_000);
  const ref = svc.db.collection(RATE).doc(hash(cfg.origin + "|" + (ip || "unknown") + "|" + window));
  await svc.db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const count = snap.exists ? snap.data().count : 0;
    if (count >= 40) fail("Too many passkey requests. Please wait or use your password.", 429);
    tx.set(ref, { count: count + 1, expiresAt: new Date((window + 2) * 300_000) });
  });
}
async function makeChallenge(svc, cfg, kind, options, uid = "") {
  const id = randomBytes(32).toString("base64url");
  await svc.db.collection(CHALLENGES).doc(id).create({
    kind, uid, origin: cfg.origin, rpID: cfg.rpID, challenge: options.challenge,
    expiresAt: new Date(Date.now() + CHALLENGE_MS),
  });
  return { id, options };
}
async function consumeChallenge(svc, cfg, id, kind, uid = "") {
  if (!safeId(id)) fail("Invalid or expired request. Please try again.", 400);
  const ref = svc.db.collection(CHALLENGES).doc(id);
  return svc.db.runTransaction(async tx => {
    const snap = await tx.get(ref);
    const c = snap.data();
    if (!snap.exists || c.kind !== kind || c.uid !== uid || c.origin !== cfg.origin ||
        c.rpID !== cfg.rpID || (c.expiresAt?.toMillis?.() || 0) <= Date.now())
      fail("Invalid or expired request. Please try again.", 400);
    tx.delete(ref); // Atomically single-use, including failed signature checks.
    return c.challenge;
  });
}
const accountsRef = (svc, uid) => svc.db.collection(ACCOUNTS).doc(uid);
const keyMap = snap => snap.exists ? (snap.data().credentials || {}) : {};

function audit(svc, tx, state, action, keyId) {
  tx.create(svc.db.collection("auditLogs").doc(), {
    actorUid: state.uid, actorEmail: state.email,
    actorRole: state.role, action, targetPath: ACCOUNTS + "/" + state.uid,
    category: "account", before: null, after: { credentialRef: keyId },
    createdAt: new Date(),
  });
}

async function registerStart(req, svc, cfg) {
  const state = await caller(req, svc, cfg, true);
  const keys = keyMap(await accountsRef(svc, state.uid).get());
  if (Object.keys(keys).length >= MAX_KEYS) fail("Remove an old passkey before adding another.");
  const options = await generateRegistrationOptions({
    rpName: "Longcroft Rota", rpID: cfg.rpID,
    userID: Buffer.from(state.uid, "utf8"),
    userName: state.username, userDisplayName: state.name,
    attestationType: "none", timeout: 60_000,
    excludeCredentials: Object.values(keys).filter(k => k.rpID === cfg.rpID)
      .map(k => ({ id: k.id, transports: k.transports || [] })),
    authenticatorSelection: { residentKey: "required", userVerification: "required" },
  });
  return makeChallenge(svc, cfg, "register", options, state.uid);
}
async function registerFinish(req, svc, cfg, body) {
  const state = await caller(req, svc, cfg, true);
  const challenge = await consumeChallenge(svc, cfg, body.id, "register", state.uid);
  let result;
  try {
    result = await verifyRegistrationResponse({
      response: body.response, expectedChallenge: challenge,
      expectedOrigin: cfg.origin, expectedRPID: cfg.rpID, requireUserVerification: true,
    });
  } catch { fail("Passkey registration failed. Please try again."); }
  if (!result.verified || !result.registrationInfo) fail("Passkey registration failed.");
  const fresh = await caller(req, svc, cfg, true);
  if (JSON.stringify(state) !== JSON.stringify(fresh)) fail("Account changed during registration. Please retry.", 409);
  const { credential, credentialDeviceType, credentialBackedUp } = result.registrationInfo;
  const keyId = hash(credential.id);
  const key = {
    id: credential.id, generation: randomBytes(16).toString("hex"),
    publicKey: encoded(credential.publicKey), counter: credential.counter,
    transports: credential.transports || [], deviceType: credentialDeviceType, backedUp: credentialBackedUp,
    label: String(body.label || "Passkey").trim().slice(0, 50) || "Passkey",
    kind: state.kind, email: state.email, cutoff: state.cutoff,
    rpID: cfg.rpID, origin: cfg.origin, employeeId: state.employeeId, role: state.role,
    passwordChangedAt: state.passwordChangedAt, passwordResetAt: state.passwordResetAt,
    validAfter: state.validAfter, createdAt: new Date().toISOString(), lastUsedAt: "",
  };
  const ref = accountsRef(svc, state.uid);
  await svc.db.runTransaction(async tx => {
    const keys = keyMap(await tx.get(ref));
    if (keys[keyId]) fail("This passkey is already registered.");
    if (Object.keys(keys).length >= MAX_KEYS) fail("Remove an old passkey before adding another.");
    tx.set(ref, { credentials: { ...keys, [keyId]: key } });
    audit(svc, tx, state, "passkeyRegistered", keyId);
  });
  return { ok: true };
}
async function authenticationStart(svc, cfg) {
  const options = await generateAuthenticationOptions({
    rpID: cfg.rpID, allowCredentials: [], userVerification: "required", timeout: 60_000,
  });
  return makeChallenge(svc, cfg, "login", options);
}
async function authenticationFinish(svc, cfg, body) {
  const challenge = await consumeChallenge(svc, cfg, body.id, "login");
  const response = body.response;
  if (!response || !publicKeyId(response.id) || typeof response.response?.userHandle !== "string" ||
      !/^[A-Za-z0-9_-]{1,100}$/.test(response.response.userHandle)) generic();
  // This is an untrusted routing hint, NOT an identity assertion.
  const uid = Buffer.from(response.response.userHandle, "base64url").toString("utf8");
  if (!safeId(uid) || encoded(uid) !== response.response.userHandle) generic();
  const state = await eligible(svc, cfg, uid);
  if (!state) generic();
  const ref = accountsRef(svc, uid);
  const keyId = hash(response.id);
  const key = keyMap(await ref.get())[keyId];
  if (!bindingMatches(key, state, cfg) || key.id !== response.id) generic();
  let result;
  try {
    result = await verifyAuthenticationResponse({
      response, expectedChallenge: challenge, expectedOrigin: cfg.origin, expectedRPID: cfg.rpID,
      credential: { id: key.id, publicKey: new Uint8Array(Buffer.from(key.publicKey, "base64url")),
        counter: key.counter, transports: key.transports || [] },
      requireUserVerification: true,
    });
  } catch { generic(); }
  if (!result.verified) generic();
  const fresh = await eligible(svc, cfg, uid);
  if (!bindingMatches(key, fresh, cfg)) generic();
  await svc.db.runTransaction(async tx => {
    const keys = keyMap(await tx.get(ref)), current = keys[keyId];
    if (!bindingMatches(current, fresh, cfg) || current.publicKey !== key.publicKey || current.generation !== key.generation ||
        current.counter !== key.counter) generic();
    tx.set(ref, { credentials: { ...keys, [keyId]: {
      ...current, counter: result.authenticationInfo.newCounter, lastUsedAt: new Date().toISOString(),
    } } });
  });
  // Never accept a UID, role or claims from the browser. Recheck just before mint.
  const final = await eligible(svc, cfg, uid);
  if (!bindingMatches(key, final, cfg)) generic();
  const token = await svc.auth.createCustomToken(uid, {
    lcPasskey: true, lcPasskeyId: keyId, lcPasskeyOrigin: cfg.origin,
    lcPasskeyGeneration: key.generation,
  });
  return { token };
}
async function listKeys(req, svc, cfg) {
  const state = await caller(req, svc, cfg);
  const keys = keyMap(await accountsRef(svc, state.uid).get());
  return { keys: Object.entries(keys).map(([id, k]) => ({
    id, label: k.label, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt,
    origin: k.origin, active: bindingMatches(k, state, cfg),
  })) };
}
async function removeKey(req, svc, cfg, body) {
  const state = await caller(req, svc, cfg, true);
  if (typeof body.keyId !== "string" || !/^[a-f0-9]{64}$/.test(body.keyId)) fail("Invalid passkey.");
  const ref = accountsRef(svc, state.uid);
  await svc.db.runTransaction(async tx => {
    const keys = keyMap(await tx.get(ref));
    if (!keys[body.keyId]) return;
    delete keys[body.keyId];
    tx.set(ref, { credentials: keys });
    audit(svc, tx, state, "passkeyRemoved", body.keyId);
  });
  return { ok: true };
}

// Use a separate private document so replacing a credential map never
// resets reminders. Transaction retries serialise simultaneous device logins.
const REMINDER_WEEK = 7 * 24 * 60 * 60 * 1000;
async function passkeyReminder(req, svc, cfg, optOut) {
  const state = await caller(req, svc, cfg);
  const account = accountsRef(svc, state.uid);
  const preference = account.collection("preferences").doc("setupReminder");
  return svc.db.runTransaction(async tx => {
    const saved = (await tx.get(preference)).data() || {};
    const now = Date.now();
    const first = saved.firstShownAt;
    const canStop = Number.isFinite(first) && now >= first + 2 * REMINDER_WEEK;
    if (saved.stopped === true) return { show: false, stopped: true };
    if (optOut) {
      if (!canStop) fail("Reminder preferences are available after two weeks.", 403);
      tx.update(preference, { stopped: true });
      return { show: false, stopped: true };
    }
    if (now < saved.lastShownAt + REMINDER_WEEK) return { show: false };
    const keys = keyMap(await tx.get(account));
    if (Object.values(keys).some(key => bindingMatches(key, state, cfg))) return { show: false };
    tx.set(preference, { firstShownAt: first ?? now, lastShownAt: now });
    return { show: true, canStop };
  });
}

// Netlify Functions v2 (Request / Response); no CORS or cross-origin enrollment.
export default async function handler(req, context) {
  try {
    if (req.method !== "POST") return json({ error: "Method not allowed." }, 405);
    const cfg = settings();
    const raw = await req.text();
    if (raw.length > 48_000) return json({ error: "Request too large." }, 413);
    let body;
    try { body = JSON.parse(raw); } catch { return json({ error: "Invalid request." }, 400); }
    if (!body || typeof body !== "object" || typeof body.action !== "string") return json({ error: "Invalid request." }, 400);
    const enabled = !!cfg && req.headers.get("origin") === cfg.origin;
    if (body.action === "availability") return json({ enabled });
    if (!enabled) return json({ error: "Passkey sign-in is not enabled on this address." }, 403);
    const svc = services();
    if (body.action === "eligible") {
      try {
        const state = await caller(req, svc, cfg);
        const records = keyMap(await accountsRef(svc, state.uid).get());
        const hasActive = Object.values(records).some(key => bindingMatches(key, state, cfg));
        return json({ eligible: true, hasActive });
      }
      catch (error) { if (error.status === 401 || error.status === 403) return json({ eligible: false, reason: error.message }); throw error; }
    }
    if (body.action === "setupReminder" || body.action === "stopReminders")
      return json(await passkeyReminder(req, svc, cfg, body.action === "stopReminders"));
    await rateLimit(svc, cfg, context?.ip);
    switch (body.action) {
      case "registerStart": return json(await registerStart(req, svc, cfg));
      case "registerFinish": return json(await registerFinish(req, svc, cfg, body));
      case "loginStart": return json(await authenticationStart(svc, cfg));
      case "loginFinish": return json(await authenticationFinish(svc, cfg, body));
      case "list": return json(await listKeys(req, svc, cfg));
      case "remove": return json(await removeKey(req, svc, cfg, body));
      default: return json({ error: "Unknown action." }, 400);
    }
  } catch (error) {
    // Do not log assertions, tokens, user data, or credential material.
    if (!error.status) console.error("Passkey function failed:", error.code || error.name || "UnexpectedError");
    return json({ error: error.status ? error.message : "Passkey service unavailable. You can still sign in with your password." }, error.status || 500);
  }
}
