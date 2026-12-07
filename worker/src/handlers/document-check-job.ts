import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { CandidateStorage } from "@ojt-job-hunter/server/candidate-storage";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";
import { extractCvInWorker, type CvScanner } from "./cv-document.js";

interface DocumentTarget {
  id: string;
  object_key: string;
  media_type: string;
  byte_size: string;
  sha256: Buffer;
}

export function createDocumentCheckJob(db: Pick<Pool, "connect" | "query">, storage: CandidateStorage, scan: CvScanner,
  inspect = extractCvInWorker) {
  let nextRecovery = 0;
  return async () => {
    if (Date.now() >= nextRecovery) {
      await db.query("select app.expire_document_checks()");
      nextRecovery = Date.now() + 60_000;
    }
    const actor = await storage();
    const { rows: [job] } = await db.query<JobLease>("select job_id,lease_token from app.claim_job('check_document',120)");
    if (!job) return false;
    const run = leaseTransaction(db, job);
    const target = await run(async tx => (await tx.query<DocumentTarget>("select * from app.open_document_check($1)", [actor.id])).rows[0]);
    if (!target) return true;

    let failure: string | null = null;
    let retry = false;
    try {
      const size = Number(target.byte_size);
      const bytes = await actor.download(target.object_key, size);
      if (bytes.length !== size || !createHash("sha256").update(bytes).digest().equals(target.sha256)) {
        failure = "unsafe_document";
      } else if (await scan(bytes) !== "clean") {
        failure = "unsafe_document";
      } else {
        const result = await inspect(bytes, target.media_type);
        if ("failure" in result && result.failure !== "no_extractable_text") {
          failure = result.failure === "document_limits" ? "inspection_failed" : result.failure;
        }
      }
    } catch {
      failure = "inspection_unavailable";
      retry = true;
    }
    await run(tx => tx.query("select app.complete_document_check($1,$2,$3)", [target.id, failure, retry]));
    return true;
  };
}
