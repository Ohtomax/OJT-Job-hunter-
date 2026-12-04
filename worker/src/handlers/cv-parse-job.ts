import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { CandidateStorage } from "@ojt-job-hunter/server/candidate-storage";
import { extractCvInWorker, type CvScanner } from "./cv-document.js";
import type { ExtractionResult } from "./cv-extraction.js";

interface JobLease {
  job_id: string;
  lease_token: string;
}

interface ParseTarget {
  id: string;
  object_key: string;
  media_type: string;
  sha256: Buffer;
}

function leaseTransaction(pool: Pick<Pool, "connect">, job: JobLease) {
  return async <Result>(operation: (db: PoolClient) => Promise<Result>): Promise<Result> => {
    const db = await pool.connect();
    let discard = false;
    try {
      await db.query("begin");
      await db.query("select set_config('app.job_id',$1,true),set_config('app.lease_token',$2,true)",
        [job.job_id, job.lease_token]);
      const result = await operation(db);
      await db.query("commit");
      return result;
    } catch (error) {
      try { await db.query("rollback"); } catch { discard = true; }
      throw error;
    } finally {
      db.release(discard);
    }
  };
}

export function createCvParseJob(
  db: Pick<Pool, "connect" | "query">, storage: CandidateStorage, scan: CvScanner,
  extract: (bytes: Buffer, mediaType: string) => Promise<ExtractionResult> = extractCvInWorker,
) {
  return async () => {
    const { rows } = await db.query<JobLease>("select job_id,lease_token from app.claim_job('parse_cv',120)");
    const job = rows[0];
    if (!job) return false;
    const inLease = leaseTransaction(db, job);
    try {
      const actor = await storage();
      const opened = await inLease(async (transaction) => (await transaction.query<ParseTarget>(
        "select * from app.open_cv_parse($1)", [actor.id],
      )).rows[0]);
      if (!opened) return true;
      const bytes = await actor.download(opened.object_key, 10 * 1024 * 1024);
      const digestMatches = createHash("sha256").update(bytes).digest().equals(opened.sha256);
      const result: ExtractionResult = digestMatches && await scan(bytes) === "clean"
        ? await extract(bytes, opened.media_type) : { failure: "unsafe_document" };
      await inLease(transaction => transaction.query(
        "select app.complete_cv_parse($1,$2,$3,$4,$5)",
        [opened.id, "text" in result ? result.text : null, "evidence" in result ? result.evidence : null,
          "evidence" in result ? "cv-parser-1" : null, "failure" in result ? result.failure : null],
      ));
    } catch {
      await inLease(transaction => transaction.query("select app.defer_cv_parse()"));
    }
    return true;
  };
}
