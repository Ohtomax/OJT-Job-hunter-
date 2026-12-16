import type { Pool, PoolClient } from "pg";
import { reserveBrowserSlot } from "@ojt-job-hunter/server/browser-slot";
import { leadPageSource, scanLeadPage } from "../adapters/lead-page.js";
import { leadDigest } from "../adapters/lead-alert.js";
import { DiscoveryFeedError } from "../adapters/licensed-json-feed.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

type Control = { root: string; revision: string; mode: "visible" | "background"; focus: boolean };
const control = async (db: PoolClient) => (await db.query<Control>("select * from app.lead_page_control()")).rows[0];

export async function runLeadPage(pool: Pick<Pool, "connect">, job: JobLease, adapter: string, scan = scanLeadPage) {
  const run = leaseTransaction(pool, job);
  const finish = (code: string) => run(db => db.query("select app.end_lead_page($1)", [code]));
  const state = await run(control);
  if (!state) return finish("scan_cancelled");
  const stop = new AbortController();
  let slot: Awaited<ReturnType<typeof reserveBrowserSlot>> = null;
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    const { policy, catalogRevision } = leadPageSource(state.root);
    const revision = policy.module === "facebook" ? leadDigest(policy.parser_version + ":" + state.root) : catalogRevision;
    if (policy.id !== adapter || revision !== state.revision) throw new DiscoveryFeedError("source_review_unavailable", null);
    slot = await reserveBrowserSlot(pool);
    if (!slot) throw new DiscoveryFeedError("browser_busy", null);
    const signal = AbortSignal.any([stop.signal, slot.signal]);
    let show: (() => Promise<void>) | undefined;
    let checking = false;
    timer = setInterval(() => {
      if (checking || signal.aborted) return;
      checking = true;
      void run(control).then(current => {
        if (!current) stop.abort();
        else if (current.focus) void show?.().catch(() => {});
      }, () => stop.abort()).finally(() => { checking = false; });
    }, 350);
    const result = await scan(policy, { signal, mode: state.mode, onWindow: focus => { show = focus; } });
    clearInterval(timer);
    signal.throwIfAborted();
    const saved = await run(async db => (await db.query<{ saved: boolean }>(
      "select app.commit_lead_alert_receipt(statement_timestamp(),$1::jsonb,$2,$3,$4) as saved",
      [JSON.stringify(result.entries), result.incomplete, result.rejected, policy.retention_days],
    )).rows[0]?.saved);
    if (!saved) await finish("scan_cancelled");
  } catch (error) {
    await finish(stop.signal.aborted ? "scan_cancelled" : error instanceof DiscoveryFeedError ? error.code : "page_scan_failed");
  } finally {
    clearInterval(timer);
    await slot?.close();
  }
}
