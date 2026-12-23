import { initializeApp, cert, getApps, getApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";

const BIN = "baseRotaRecycleBin";
const KEEP = 5 * 86400000;
const groups = ["shifts", "week2Shifts"];

export function binDatabase() {
  let app = getApps().find(a => a.name === "rota-recovery");
  if (!app) {
    const key = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (key.private_key) key.private_key = key.private_key.replace(/\\n/g, "\n");
    app = initializeApp({ credential: cert(key) }, "rota-recovery");
  }
  return getFirestore(app);
}

class BinError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function check(ok, message, status = 409) {
  if (!ok) throw new BinError(status, message);
}
function londonDay() {
  return new Intl.DateTimeFormat("sv-SE", {timeZone:"Europe/London"}).format(new Date());
}
function monday(id) {
  if (typeof id !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(id)) return false;
  const d = new Date(id + "T00:00:00Z");
  return d.getUTCDay() === 1 && d.toISOString().slice(0,10) === id;
}
function authorise(token, profile) {
  const legacy = token.email === "editor@longcroft.local";
  const role = legacy ? "admin" : profile?.role;
  check(
    profile?.accountEnabled !== false && profile?.mustChangePassword !== true &&
    profile?.adminResetInProgress !== true &&
    token.auth_time >= (profile?.adminSessionNotBefore ?? 0) &&
    token.email !== "viewer@longcroft.local" && ["admin","senior"].includes(role),
    "An active Senior or Admin account is required.", 403);
  return role;
}

async function operate(db, token, body) {
  const bin = db.collection(BIN);
  const versions = db.collection("baseTemplateVersions");
  const { action, id, target } = body;
  return db.runTransaction(async tx => {
    const profile = await tx.get(db.collection("users").doc(token.uid));
    const role = authorise(token, profile.data());
    const audit = (ref, before, after) => tx.create(db.collection("auditLogs").doc(), {
      actorUid: token.uid, actorEmail: token.email || null, actorRole: role,
      action, category: BIN, targetPath: ref.path, before, after,
      createdAt: FieldValue.serverTimestamp(),
    });
    const today = londonDay();
    if (action === "list") {
      const entries = await tx.get(bin.where("expiresAt", ">", Timestamp.now()));
      const now = Date.now();
      const items = entries.docs.map(snap => {
        const data = snap.data();
        return { id: snap.id, date: data.version.effectiveFrom,
          weeks: Number(data.version.patternLength) === 2 ? 2 : 1,
          cancelled: data.cancelledAt.toMillis(), expires: data.expiresAt.toMillis(),
          by: data.by };
      }).filter(item => item.expires > now).sort((a,b) => b.cancelled - a.cancelled);
      return {items, today, now};
    }
    if (action === "empty") {
      check(role === "admin", "Only an Admin can empty the bin.", 403);
      // Only remove IDs the administrator saw and confirmed.
      check(Array.isArray(body.ids) && body.ids.length && body.ids.length <= 200 &&
        body.ids.every(key => typeof key === "string" && /^[a-zA-Z0-9]{20}$/.test(key)),
        "Refresh the bin and try again.", 400);
      const docs = await tx.getAll(...[...new Set(body.ids)].map(key => bin.doc(key)));
      for (const snap of docs) {
        if (!snap.exists) continue;
        tx.delete(snap.ref);
        audit(snap.ref, {effectiveFrom: snap.data().version.effectiveFrom}, null);
      }
      return {ok:true};
    }
    if (action === "cancel") {
      check(monday(id) && id > today, "Only future pending Mondays can be cancelled.");
      const ref = versions.doc(id);
      const snap = await tx.get(ref);
      const version = snap.data();
      check(snap.exists && version.effectiveFrom === id && version.status === "pending",
        "This change is no longer pending. Refresh the rota.");
      check((version.updatedAt ?? null) === body.updatedAt, "This change has been amended. Refresh and review it first.");
      const snapshots = await Promise.all(groups.map(name => tx.get(ref.collection(name))));
      const backup = bin.doc();
      const cancelledAt = Timestamp.now();
      tx.create(backup, {
        version, by: profile.data()?.displayName || profile.data()?.username || (role === "admin" ? "Admin" : "Senior"),
        cancelledAt, expiresAt: Timestamp.fromMillis(cancelledAt.toMillis() + KEEP),
        ...Object.fromEntries(groups.map((name,i) => [name, snapshots[i].docs.map(s => ({id:s.id, data:s.data()}))])),
      });
      for (const group of snapshots) for (const s of group.docs) tx.delete(s.ref);
      tx.delete(ref);
      audit(backup, {effectiveFrom:id, patternLength:version.patternLength || 1}, {status:"cancelled"});
      return {ok:true};
    }
    check(action === "restore" && typeof id === "string" && /^[a-zA-Z0-9]{20}$/.test(id), "Invalid request.", 400);
    check(monday(target) && target > today, "Select a future Monday.");
    const backup = await tx.get(bin.doc(id));
    check(backup.exists, "This change has already been restored or removed.");
    const data = backup.data();
    const ref = versions.doc(target);
    const conflicts = await Promise.all([tx.get(ref), tx.get(versions.where("effectiveFrom","==",target).limit(1)),
      ...groups.map(name => tx.get(ref.collection(name).limit(1)))]);
    check(!conflicts[0].exists && conflicts.slice(1).every(q => q.empty),
      "This Monday already has a change or shift data. Select another Monday.");
    check(data.expiresAt.toMillis() > Date.now(), "The five-day recovery window has ended.");
    tx.create(ref, {...data.version, effectiveFrom:target, status:"pending",
      updatedAt:new Date().toISOString(), updatedBy:token.email || token.uid});
    for (const name of groups) for (const shift of data[name]) {
      tx.create(ref.collection(name).doc(shift.id), shift.data);
    }
    tx.delete(backup.ref);
    audit(backup.ref, {effectiveFrom:data.version.effectiveFrom}, {effectiveFrom:target, status:"pending"});
    return {ok:true};
  });
}

export default async function handler(request) {
  const reply = (data,status=200) => Response.json(data,{status,headers:{"Cache-Control":"no-store"}});
  try {
    check(request.method === "POST", "POST required.", 405);
    const bearer = request.headers.get("authorization")?.match(/^Bearer (\S+)$/i);
    check(bearer, "Sign in again.", 401);
    const db = binDatabase();
    const token = await getAuth(getApp("rota-recovery")).verifyIdToken(bearer[1], true).catch(() => null);
    check(token, "Session expired. Sign in again.", 401);
    const body = await request.json().catch(() => null);
    check(body && typeof body.action === "string", "Invalid request.", 400);
    return reply(await operate(db, token, body));
  } catch (error) {
    if (error instanceof BinError) return reply({error:error.message}, error.status);
    console.error("Rota recovery failed", error.code || error.name);
    return reply({error:"Could not confirm the operation. Refresh the rota and bin before retrying."},500);
  }
}
