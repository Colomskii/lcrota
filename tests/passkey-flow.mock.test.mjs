// Offline unit/flow tests. WebAuthn cryptography and Firebase are deliberately
// mocked; this does NOT replace real-device and Firebase rule tests.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { randomBytes } from "node:crypto";
const uid = "testStaffUid", other = "anotherUid", origin = "http://localhost:8888";
const docs = new Map();
const users = new Map();
const tokens = new Map();
let minted = [];
const clone = value => structuredClone(value);
const ref = path => ({
  path,
  async get() {
    const data = docs.get(path);
    return { exists: data !== undefined, data: () => {
      if (data === undefined) return undefined;
      const result = clone(data);
      if (result.expiresAt instanceof Date) result.expiresAt = { toMillis: () => data.expiresAt.getTime() };
      return result;
    } };
  },
  async create(data) { assert(!docs.has(path)); docs.set(path, clone(data)); },
});
const db = {
  collection(name) { return { doc: (id = randomBytes(10).toString("hex")) => ref(name + "/" + id) }; },
  async runTransaction(fn) {
    const writes = [];
    const result = await fn({
      get: r => r.get(),
      set: (r, data) => writes.push(() => docs.set(r.path, clone(data))),
      create: (r, data) => writes.push(() => r.create(data)),
      delete: r => writes.push(() => docs.delete(r.path)),
    });
    for (const write of writes) await write();
    return result;
  },
};
const auth = {
  async getUser(id) {
    if (!users.has(id)) throw Object.assign(new Error("Missing"), { code: "auth/user-not-found" });
    return clone(users.get(id));
  },
  async verifyIdToken(token, revoked) { assert.equal(revoked, true); if (!tokens.has(token)) throw Error("Invalid"); return tokens.get(token); },
  async createCustomToken(id, claims) { minted.push({ id, claims }); return "mock-custom-token-" + id; },
};
function seed(id, name, role = "staff") {
  users.set(id, { uid: id, email: name + "@longcroft.internal", disabled: false, tokensValidAfterTime: "initial",
    providerData: [{providerId:"password"}] });
  const employeeId = "emp-" + id;
  docs.set("users/" + id, { employeeId, username: name, role, displayName: name, accountEnabled:true,
    mustChangePassword:false, passwordChangedAt:"original" });
  docs.set("employees/" + employeeId, { authUid:id, accountRole:role, accountEnabled:true,
    mustChangePassword:false, passwordChangedAt:"original", active:true });
}
const mocks = {
  initializeApp: () => ({}), cert: x => x, getApps: () => [],
  getAuth: () => auth, getFirestore: () => db,
  generateRegistrationOptions: async o => {
    assert.equal(o.authenticatorSelection.userVerification, "required");
    assert.equal(o.authenticatorSelection.residentKey, "required");
    return { challenge: randomBytes(20).toString("hex") };
  },
  generateAuthenticationOptions: async o => {
    assert.equal(o.userVerification,"required"); assert.deepEqual(o.allowCredentials, []);
    return { challenge: randomBytes(20).toString("hex") };
  },
  verifyRegistrationResponse: async o => {
    assert.equal(o.expectedOrigin, origin); assert.equal(o.expectedRPID,"localhost");
    assert.equal(o.requireUserVerification,true);
    assert.equal(o.expectedChallenge,o.response.challenge);
    return { verified:true, registrationInfo: { credential:{id:"mockCredential",publicKey:new Uint8Array([1,2]),counter:0},credentialDeviceType:"multiDevice",credentialBackedUp:true } };
  },
  verifyAuthenticationResponse: async o => {
    assert.equal(o.expectedOrigin,origin); assert.equal(o.expectedRPID,"localhost");
    assert.equal(o.requireUserVerification,true);
    assert.equal(o.expectedChallenge,o.response.challenge);
    if (o.response.invalid) throw Error("Bad signature");
    return {verified:true,authenticationInfo:{newCounter:0}};
  },
};
globalThis.__passkeyTestMocks = mocks;
// Replace external imports ONLY for this test; exercise the exact function logic.
let source = await readFile(new URL("../netlify/functions/passkey-auth.mjs",import.meta.url),"utf8");
source = source.replace(/import\s*\{([^}]+)\}\s*from\s*"(?:firebase-admin\/[^"]+|@simplewebauthn\/server)";/g,
  (_, names) => "const {" + names + "} = globalThis.__passkeyTestMocks;");
const {default:handler} = await import("data:text/javascript;base64," + Buffer.from(source).toString("base64"));
process.env.PASSKEY_ORIGIN = origin;
process.env.PASSKEY_ALLOWED_UIDS = uid;
process.env.FIREBASE_SERVICE_ACCOUNT_JSON = "{}";
seed(uid,"staff-test");
seed(other,"other-test");
const recent = () => Math.floor(Date.now()/1000);
tokens.set("staffPassword",{uid,auth_time:recent(),firebase:{sign_in_provider:"password"}});
tokens.set("staffPasskey",{uid,auth_time:recent(),firebase:{sign_in_provider:"custom"}});
tokens.set("otherPassword",{uid:other,auth_time:recent(),firebase:{sign_in_provider:"password"}});
let ipSeq = 1;
async function call(action, data={}, token=null, requestOrigin=origin) {
  const res = await handler(new Request(origin+"/.netlify/functions/passkey-auth",{
    method:"POST",headers:{origin:requestOrigin,"Content-Type":"application/json",...(token?{Authorization:"Bearer "+token}:{})},
    body:JSON.stringify({action,...data}),
  }),{ip:"mock-" + ipSeq++});
  return {status:res.status,data:await res.json()};
}
async function start(token="staffPassword") {
  const r = await call("registerStart",{},token);
  assert.equal(r.status,200);
  return r.data;
}
async function loginAttempt(options={}) {
  const r = await call("loginStart"); assert.equal(r.status,200);
  const response={id:"mockCredential",challenge:r.data.options.challenge,
    response:{userHandle:Buffer.from(options.uid||uid).toString("base64url")},invalid:options.invalid};
  const request={id:r.data.id,response};
  return {result:await call("loginFinish",request),request};
}

test("disabled origin and eligibility, enrolment, login, reset and revocation",async()=>{
  assert.equal((await call("availability")).data.enabled,true);
  assert.equal((await call("availability",{},null,"https://wrong.test")).data.enabled,false);
  assert.equal((await call("loginStart",{},null,"https://wrong.test")).status,403);
  assert.equal((await call("eligible",{},"otherPassword")).data.eligible,false);
  assert.equal((await call("registerStart",{},"staffPasskey")).status,403);
  assert.equal((await call("registerStart")).status,401);
  const a=await start();
  const registration={id:a.id,label:"Mac",response:{challenge:a.options.challenge}};
  assert.equal((await call("registerFinish",registration,"staffPassword")).status,200);
  assert.equal((await call("registerFinish",registration,"staffPassword")).status,400);
  assert.equal((await call("list",{},"staffPassword")).data.keys.length,1);
  const l=await loginAttempt();
  assert.equal(l.result.status,200);
  assert.equal(minted.at(-1).id,uid);
  assert.equal(minted.at(-1).claims.lcPasskey,true);
  assert.equal((await call("loginFinish",l.request)).status,400);
  assert.equal((await loginAttempt({invalid:true})).result.status,401);
  assert.equal((await loginAttempt({uid:other})).result.status,401);
  users.get(uid).disabled=true;
  assert.equal((await loginAttempt()).result.status,401);
  users.get(uid).disabled=false;
  const profile=docs.get("users/"+uid), employee=docs.get("employees/emp-"+uid);
  // An attacker editing the client-writable profile alone cannot bypass the
  // trusted employee temporary-password state.
  employee.mustChangePassword=true;
  assert.equal((await loginAttempt()).result.status,401);
  assert.equal((await call("registerStart",{},"staffPassword")).status,403);
  employee.mustChangePassword=false;
  profile.passwordResetAt="reset";
  profile.passwordChangedAt=employee.passwordChangedAt="new";
  users.get(uid).tokensValidAfterTime="new";
  assert.equal((await loginAttempt()).result.status,401);
  const list=await call("list",{},"staffPassword");
  assert.equal(list.data.keys[0].active,false);
  assert.equal((await call("remove",{keyId:list.data.keys[0].id},"staffPassword")).status,200);
  assert.equal((await loginAttempt()).result.status,401);
  const b=await start();
  assert.equal((await call("registerFinish",{id:b.id,response:{challenge:b.options.challenge}},"staffPassword")).status,200);
  assert.equal((await loginAttempt()).result.status,200);
  profile.role=employee.accountRole="admin";
  assert.equal((await loginAttempt()).result.status,401);
  assert.equal((await call("registerStart",{},"staffPassword")).status,403);
  assert.equal((await call("list",{},"staffPasskey")).status,403);
  process.env.PASSKEY_ALLOWED_UIDS="";
  assert.equal((await call("availability")).data.enabled,false);
});
