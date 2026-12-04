import type { Pool } from "pg";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";

export function createCvOrphanSweep(db: Pick<Pool, "query">, storage: CandidateStorage) {
  return async () => {
    const actor = await storage();
    const { rows } = await db.query<{ cleanup_id: string; object_key: string }>(
      "select * from app.claim_cv_upload_orphan($1)", [actor.id],
    );
    const item = rows[0];
    if (!item) return false;
    await actor.remove(item.object_key);
    await db.query("select app.finish_cv_upload_orphan($1)", [item.cleanup_id]);
    return true;
  };
}
