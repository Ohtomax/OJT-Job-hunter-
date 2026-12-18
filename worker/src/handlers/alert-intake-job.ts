import type { Pool } from "pg";
import { z } from "zod";
import { readAlertSpool, type AlertDelivery } from "../adapters/alert-spool.js";
import type { SourceRegistration } from "../adapters/source-registry.js";
import { parseJobAlert } from "../adapters/job-alert.js";
import { parseFreelancerNewsletter } from "../adapters/freelancer-newsletter.js";
import { parseFacebookGroupAlert } from "../adapters/facebook-group-alert.js";
import { DiscoveryFeedError } from "../adapters/licensed-json-feed.js";
import { runLeadPage } from "./lead-page-job.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const payload = z.object({
  source_id: z.uuid(), source_revision: z.int().positive(),
  receipt: z.string().regex(/^(invalid:)?[a-f\d]{64}$/), adapter_id: z.string(), page: z.literal(true).optional(),
});
type SourceRow = { id: string; version: string; adapter_id: string };
type Delivery = { sourceId: string; revision: string; data: AlertDelivery };

export function createAlertIntakeWorker(pool: Pick<Pool, "connect" | "query">, root: string | undefined, registered: SourceRegistration[],
  pages?: typeof runLeadPage) {
  const byId = new Map(registered.map(({ policy }) => [policy.id, policy]));
  let nextCheck = 0;
  const deliveries = new Map<string, Delivery>();
  const index = (source: string, key: string) => `${source}:${key}`;

  return async () => {
    const sources = (await pool.query<SourceRow>("select * from app.active_alert_sources()")).rows;
    if (!sources.length && !pages) {
      deliveries.clear();
      return false;
    }
    if (nextCheck <= Date.now()) {
      nextCheck = Date.now() + 60_000;
      deliveries.clear();
      if (pages) await pool.query("select app.schedule_lead_pages()");
      for (const source of sources) {
        const policy = byId.get(source.adapter_id);
        if (!policy) continue;
        const check = async (reason: string | null) => {
          if (policy.module === "jobs" && !policy.simulated) {
            await pool.query("select app.record_job_handoff($1,$2,$3)", [source.id, source.version, reason]);
          }
        };
        if (!root) {
          await check("handoff_disabled");
          continue;
        }
        try {
          const scan = await readAlertSpool(root, policy);
          const keys = scan.deliveries.map(delivery => delivery.rejected ? "invalid:" + delivery.fingerprint : delivery.fingerprint);
          const { rows } = await pool.query<{ acknowledged: string[] }>("select app.queue_alert_receipts($1,$2,$3) as acknowledged",
            [source.id, source.version, keys]);
          const acknowledged = new Set(rows[0]?.acknowledged ?? []);
          for (const [i, data] of scan.deliveries.entries()) {
            if (acknowledged.has(keys[i])) await data.acknowledge();
            else deliveries.set(index(source.id, keys[i]), { sourceId: source.id, revision: source.version, data });
          }
          if (scan.overflow) console.warn("A local notification intake exceeded its pending delivery limit.");
          await check(scan.overflow ? "handoff_full" : null);
        } catch {
          await check("handoff_unavailable").catch(() => {});
          console.warn("A local notification source could not be read.");
        }
      }
    }

    const { rows } = await pool.query<JobLease & { payload: unknown }>("select * from app.claim_job('ingest_alert',90)");
    const job = rows[0];
    if (!job) return false;
    const run = leaseTransaction(pool, job);
    const details = payload.safeParse(job.payload);
    if (!details.success) {
      await run(db => db.query("select app.finish_job($1,$2,'invalid_alert_job',null)", [job.job_id, job.lease_token]));
      return true;
    }
    if (details.data.page) {
      if (pages) await pages(pool, job, details.data.adapter_id);
      else await run(db => db.query("select app.end_lead_page('page_scan_unavailable')"));
      return true;
    }
    const key = index(details.data.source_id, details.data.receipt);
    const pending = deliveries.get(key);
    const live = sources.find(source => source.id === details.data.source_id && source.version === String(details.data.source_revision));
    if (!pending || !live || pending.revision !== live.version || pending.sourceId !== live.id) {
      await run(db => db.query("select app.finish_job($1,$2,$3,$4)", [job.job_id, job.lease_token,
        live ? "notification_not_ready" : null, live ? new Date(Date.now() + 65_000) : null]));
      return true;
    }
    const { envelope, rejected, acknowledge } = pending.data;
    const policy = byId.get(live.adapter_id);
    await run(async db => {
      if (envelope && policy?.module === "jobs") {
        try {
          const entries = parseJobAlert(policy, envelope);
          const { rows } = await db.query<{ saved: boolean }>(
            "select app.commit_job_alert_receipt($1,$2::jsonb,$3::jsonb,$4,$5,$6) as saved",
            [envelope.received_at, JSON.stringify(entries.observations), JSON.stringify(entries.previews),
              entries.skipped, entries.rejected, entries.duplicates],
          );
          return rows[0]?.saved === true;
        } catch (error) {
          if (!(error instanceof DiscoveryFeedError)) throw error;
          const { rows } = await db.query<{ saved: boolean }>("select app.commit_alert_receipt($1,0,1,$2) as saved",
            [envelope.received_at, error.code]);
          return rows[0]?.saved === true;
        }
      }
      if (envelope && policy && (policy.module === "freelancer" || policy.module === "facebook")) {
        try {
          const parsed = policy.module === "freelancer"
            ? parseFreelancerNewsletter(policy, envelope) : parseFacebookGroupAlert(policy, envelope);
          const { rows } = await db.query<{ saved: boolean }>(
            "select app.commit_lead_alert_receipt($1,$2::jsonb,$3,$4,$5) as saved",
            [envelope.received_at, JSON.stringify(parsed.entries), parsed.incomplete, parsed.rejected, Math.min(90, policy.retention_days)],
          );
          return rows[0]?.saved === true;
        } catch (error) {
          if (!(error instanceof DiscoveryFeedError)) throw error;
          const { rows } = await db.query<{ saved: boolean }>("select app.commit_alert_receipt($1,0,1,$2) as saved",
            [envelope.received_at, error.code]);
          return rows[0]?.saved === true;
        }
      }
      const { rows } = await db.query<{ saved: boolean }>("select app.commit_alert_receipt($1,$2,$3,$4) as saved",
        [envelope?.received_at ?? null, envelope ? 1 : 0, rejected ? 1 : 0, rejected ?? "alert_preview_unverified"]);
      if (!rows[0]?.saved) return;
      // Delete the handoff only after the receipt transaction commits.
      return true;
    }).then(async saved => {
      if (saved) {
        await acknowledge();
        deliveries.delete(key);
      }
    });
    return true;
  };
}
