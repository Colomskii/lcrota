import { Timestamp } from "firebase-admin/firestore";
import { binDatabase } from "./base-rota-bin.mjs";

// Expiry is enforced independently on list and restore, even if a run is missed.
export const config = { schedule: "@hourly" };
export default async function expire() {
  const db = binDatabase();
  const expired = await db.collection("baseRotaRecycleBin")
    .where("expiresAt", "<=", Timestamp.now()).limit(400).get();
  if (expired.empty) return;
  const batch = db.batch();
  expired.docs.forEach(item => batch.delete(item.ref));
  await batch.commit();
}
