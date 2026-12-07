import { createHash, randomUUID } from "node:crypto";
import type { CandidateStorage } from "@ojt-job-hunter/server/candidate-storage";
import type { Pool } from "pg";
import { renderLetterPdf, UnsupportedLetterText } from "@ojt-job-hunter/server/letter-pdf";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";
import { buildPacket, packetInput, prepareTailoring, type TailoringPrompt } from "./application-packet.js";

const maxLetterBytes = 1024 * 1024;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest();

export function createTailoringWorker(
  pool: Pick<Pool, "connect" | "query">,
  storage: CandidateStorage,
  infer: (prompt: TailoringPrompt) => Promise<unknown>,
) {
  return async function runOne() {
    const { rows } = await pool.query<JobLease>("select job_id,lease_token from app.claim_job('tailor',180)");
    const job = rows[0];
    if (!job) return false;
    const run = leaseTransaction(pool, job);
    try {
      const opened = await run(async db => (await db.query<{ context: unknown }>("select app.open_tailoring() as context")).rows[0]?.context);
      if (!opened) {
        await run(db => db.query("select app.finish_job($1,$2,null,null)", [job.job_id, job.lease_token]));
        return true;
      }
      const input = packetInput.parse(opened);
      const prompt = prepareTailoring(input);
      const output = prompt.cv_evidence.length || prompt.document_requirements?.length
        ? await infer(prompt) : { model_version: "no-evidence", mappings: [], answers: [] };
      const packet = buildPacket(input, prompt, output);
      const draftId = randomUUID();
      let digest: Buffer | null = null;
      let size: number | null = null;
      if (input.requires_pdf && packet.cover_letter_text) {
        const bytes = await renderLetterPdf(packet.cover_letter_text).catch((error: unknown) => {
          if (!(error instanceof UnsupportedLetterText)) throw error;
          return null;
        });
        if (!bytes || bytes.length > maxLetterBytes) {
          packet.review_flags.push("letter_pdf_unavailable");
        } else {
          const actor = await storage();
          const key = await run(async db => (await db.query<{ key: string | null }>(
            "select app.reserve_tailored_letter($1,$2) as key", [draftId, actor.id],
          )).rows[0]?.key);
          if (!key) throw new Error("Letter reservation is unavailable.");
          await actor.upload(key, bytes, "application/pdf");
          const downloaded = await actor.download(key, maxLetterBytes);
          digest = sha256(bytes);
          if (downloaded.length !== bytes.length || !digest.equals(sha256(downloaded))) {
            throw new Error("Letter verification failed.");
          }
          size = bytes.length;
        }
      }
      await run(db => db.query("select app.complete_tailoring($1,$2,$3,$4,$5)", [draftId, packet, input.full_name, digest, size]));
    } catch {
      await run(db => db.query("select app.defer_tailoring()"));
    }
    return true;
  };
}
