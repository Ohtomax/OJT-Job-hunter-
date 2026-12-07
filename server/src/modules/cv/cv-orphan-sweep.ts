import type { Pool } from "pg";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";

const recovery = {
  cv: { claim: "select * from app.claim_cv_upload_orphan($1)", finish: "select app.finish_cv_upload_orphan($1)" },
  document: { claim: "select * from app.claim_document_upload_orphan($1)", finish: "select app.finish_document_upload_orphan($1)" },
};

export function createCvOrphanSweep(db: Pick<Pool, "query">, storage: CandidateStorage, kind: keyof typeof recovery = "cv") {
  const query = recovery[kind];
  return async () => {
    const actor = await storage();
    const { rows } = await db.query<{ cleanup_id: string; object_key: string }>(
      query.claim, [actor.id],
    );
    const item = rows[0];
    if (!item) return false;
    await actor.remove(item.object_key);
    await db.query(query.finish, [item.cleanup_id]);
    return true;
  };
}
