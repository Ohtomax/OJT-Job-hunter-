import type { Pool } from "pg";
import { z } from "zod";
import { artifactSchema, maxApplicationFiles, validArtifactOrder } from "../adapters/application-message.js";
import type { ReconciliationResult, SentEvidence } from "../adapters/gmail-reconciliation.js";
import { exchangeLeasedMailbox, type MailboxAccess } from "../queue/leased-mailbox.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const contextSchema = z.object({
  user_id: z.uuid(), mailbox_id: z.uuid(), mailbox_version: z.string().nullable(), mailbox_address: z.email().nullable(),
  message_id: z.string(), sender: z.email(), recipient: z.email(), subject: z.string().max(200), body: z.string().max(20_000),
  handoff_at: z.string(), artifacts: z.array(artifactSchema).min(1).max(maxApplicationFiles).refine(validArtifactOrder),
});

export function createReconciliationWorker(pool: Pick<Pool, "connect" | "query">, options: {
  access?: MailboxAccess; search(access: string, expected: SentEvidence): Promise<ReconciliationResult>;
}) {
  return {
    async recover() {
      const { rows } = await pool.query<{ recovered: number }>("select app.recover_expired_dispatches() as recovered");
      return rows[0]?.recovered ?? 0;
    },

    async runOne() {
      const { rows } = await pool.query<JobLease>("select job_id,lease_token from app.claim_job('reconcile',120)");
      const job = rows[0];
      if (!job) return false;
      const run = leaseTransaction(pool, job);
      const opened = await run(async db => (await db.query<{ context: unknown }>("select app.open_reconciliation() as context")).rows[0]?.context);
      if (!opened) {
        await run(db => db.query("select app.finish_job($1,$2,null,null)", [job.job_id, job.lease_token]));
        return true;
      }
      const context = contextSchema.safeParse(opened);
      let outcome: ReconciliationResult = { result: "sent_search_unavailable" };
      if (context.success && context.data.mailbox_version && context.data.mailbox_address) {
        const current = context.data;
        try {
          const access = options.access ? await exchangeLeasedMailbox(run, options.access, { userId: current.user_id,
            connectionId: current.mailbox_id, version: context.data.mailbox_version, address: context.data.mailbox_address }) : "fixture";
          outcome = await options.search(access, current);
        } catch { /* The durable hold persists while Gmail is unavailable. */ }
      }
      await run(db => db.query("select app.finish_reconciliation($1,$2,$3,$4,$5)", [outcome.result,
        context.success ? context.data.mailbox_version : null, outcome.result === "verified" ? outcome.messageId : null,
        outcome.result === "verified" ? outcome.threadId : null, outcome.result === "verified" ? outcome.acceptedAt : null]));
      return true;
    },
  };
}
