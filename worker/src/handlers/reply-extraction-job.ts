import type { Pool } from "pg";
import { z } from "zod";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";
import { prepareReply, replyParserVersion, validateReply, type ReplyPrompt } from "./reply-evidence.js";

const input = z.object({ body: z.string().max(100_000) });

export function createReplyWorker(pool: Pick<Pool, "connect" | "query">, infer: (prompt: ReplyPrompt) => Promise<unknown>) {
  return async function runOne() {
    const { rows } = await pool.query<JobLease>("select job_id,lease_token from app.claim_job('extract_reply',90)");
    const job = rows[0];
    if (!job) return false;
    const run = leaseTransaction(pool, job);
    try {
      const opened = await run(async db => (await db.query<{ context: unknown }>("select app.open_reply_extraction() as context")).rows[0]?.context);
      if (!opened) {
        await run(db => db.query("select app.finish_job($1,$2,null,null)", [job.job_id, job.lease_token]));
        return true;
      }
      const parsed = input.parse(opened);
      const prompt = prepareReply(parsed.body);
      const proposal = prompt.current_reply ? await infer(prompt) : null;
      const extracted = validateReply(prompt, proposal);
      await run(db => db.query("select app.finish_reply_extraction($1,$2::jsonb)", [replyParserVersion, extracted]));
    } catch {
      await run(db => db.query("select app.defer_reply_extraction()"));
    }
    return true;
  };
}
