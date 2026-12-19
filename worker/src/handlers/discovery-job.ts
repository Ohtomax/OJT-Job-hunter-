import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { RateStore } from "@ojt-job-hunter/server/redis-rate-store";
import { reserveBrowserSlot } from "@ojt-job-hunter/server/browser-slot";
import { z } from "zod";
import { normalizeDiscoveryBatch, registeredAdapter, type BoardDiagnostics, type DiscoveryAdapter, type DiscoveryBrowserControl, type DiscoveryPage, type SearchFilters } from "../adapters/discovery-feed.js";
import { DiscoveryFeedError } from "../adapters/licensed-json-feed.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const payload = z.object({
  rule_id: z.uuid(), rule_version: z.int().positive(), adapter_id: registeredAdapter,
  run_id: z.uuid().optional(), cycle: z.int().optional(),
});

interface DiscoverLease extends JobLease { user_id: string; payload: unknown }

async function recordDiagnostics(db: PoolClient, report: BoardDiagnostics) {
  const { stage, http_status, cards, details, barrier, skipped } = report;
  return (await db.query<{ saved: boolean }>(
    "select app.record_board_diagnostics($1,$2,$3,$4,$5,$6) as saved",
    [stage, http_status, cards, details, barrier, skipped],
  )).rows[0]?.saved === true;
}

interface SearchRule {
  target_titles: string[];
  locations: string[];
  work_modes: string[];
  required_keywords: string[];
  excluded_keywords: string[];
}

export function createDiscoveryWorker(
  pool: Pick<Pool, "connect" | "query">, adapters: DiscoveryAdapter[], budgetStore?: RateStore,
  canRead: () => Promise<boolean> = async () => true,
) {
  const byId = new Map(adapters.map(adapter => [adapter.id, adapter]));
  const registered = adapters.filter(adapter => adapter.catalogRevision).map(adapter => adapter.id);
  const legacy = adapters.filter(adapter => !adapter.catalogRevision).map(adapter => adapter.id);
  const pages = new Map<string, { page: DiscoveryPage; expires: number }>();

  return {
    async schedule() {
      if (!await canRead()) return 0;
      const historical = await pool.query<{ count: number }>("select app.schedule_discovery($1) as count", [legacy]);
      const next = registered.length
        ? await pool.query<{ count: number }>("select app.schedule_registered_discovery($1) as count", [registered])
        : null;
      return (historical.rows[0]?.count ?? 0) + (next?.rows[0]?.count ?? 0);
    },
    async runOne() {
      if (!await canRead()) return false;
      const { rows } = await pool.query<DiscoverLease>("select * from app.claim_job('discover',90)");
      const job = rows[0];
      if (!job) return false;
      const run = leaseTransaction(pool, job);
      const data = payload.safeParse(job.payload);
      const runId = data.success ? data.data.run_id : undefined;
      let barrierReport: BoardDiagnostics | undefined;
      let throttle: { report: BoardDiagnostics; seconds: number } | undefined;
      const saveThrottle = async (db: PoolClient, seconds: number) => (await db.query<{saved:boolean}>(
        "select app.record_board_throttle($1) as saved",[seconds],
      )).rows[0]?.saved === true;
      const finish = (errorCode: string | null, seconds: number | null, report?: BoardDiagnostics,
        providerRetrySeconds?: number) => run(async db => {
        const next = seconds === null ? null : new Date(Date.now() + seconds * 1_000);
        if (runId && errorCode) {
          if (report && await recordDiagnostics(db, report) && providerRetrySeconds !== undefined) {
            await saveThrottle(db, providerRetrySeconds);
          }
          await db.query("select app.set_registered_discovery_failure($1,$2)", [errorCode, next]);
        }
        await db.query("select app.finish_job($1,$2,$3,$4)", [job.job_id, job.lease_token, errorCode, next]);
      });
      try {
        const adapter = data.success ? byId.get(data.data.adapter_id) : undefined;
        if (!data.success || !adapter || Boolean(adapter.catalogRevision) !== Boolean(runId)) {
          await finish("discovery_adapter_unavailable", null);
          return true;
        }
        const params = data.data;
        const context = await run(async db => {
          const { rows } = await db.query<SearchRule>(
            `select target_titles,locations,work_modes,required_keywords,excluded_keywords
             from app.rules where user_id=$1 and id=$2 and version=$3 and enabled`,
            [job.user_id, params.rule_id, params.rule_version],
          );
          const rule = rows[0];
          if (!rule) return null;
          const filters: SearchFilters = {
            titles: rule.target_titles, locations: rule.locations, workModes: rule.work_modes,
            requiredKeywords: rule.required_keywords, excludedKeywords: rule.excluded_keywords,
          };
          const searchHash = createHash("sha256").update(JSON.stringify(filters));
          if (adapter.catalogRevision) searchHash.update(adapter.catalogRevision);
          const queryDigest = searchHash.digest();
          const checkpoint = (await db.query<{ version: string; cursor_value: string | null }>(
            `select version,cursor_value from app.discovery_cursors
             where user_id=$1 and rule_id=$2 and rule_version=$3 and adapter_id=$4 and query_digest=$5`,
            [job.user_id, params.rule_id, params.rule_version, adapter.id, queryDigest],
          )).rows[0];
          return { filters, queryDigest, version: checkpoint?.version ?? null, cursor: checkpoint?.cursor_value ?? null };
        });
        if (!context) {
          await finish(runId ? "rule_changed" : null, null);
          return true;
        }

        if (runId) {
          const active = await run(async db => (await db.query<{ active: boolean }>(
            "select app.begin_registered_discovery_read($1) as active", [adapter.catalogRevision],
          )).rows[0]?.active === true);
          if (!active) {
            await finish("discovery_admission_changed", null);
            return true;
          }
        }

        if (adapter.budget) {
          if (!budgetStore) throw new DiscoveryFeedError("provider_budget_unavailable", 30);
          const timeout = await budgetStore.retryAfter("discovery_provider", adapter.budget.key, adapter.budget.perMinute, 60_000);
          if (timeout > 0) {
            if (runId) await finish("provider_budget_deferred", Math.min(300, timeout));
            else await run(db => db.query("select app.defer_discovery_budget($1)", [Math.min(300, timeout)]));
            return true;
          }
        }
        const cancellation = new AbortController();
        let focus: (() => Promise<void>) | undefined;
        let browser: DiscoveryBrowserControl | undefined;
        if (runId && adapter.usesBrowser) {
          const mode = await run(async db => (await db.query<{ mode: DiscoveryBrowserControl["mode"] | null }>(
            "select app.prepare_registered_browser() as mode")).rows[0]?.mode);
          if (!mode) {
            await finish("discovery_admission_changed", null);
            return true;
          }
          browser = { mode, attach: show => { focus = show; } };
        }
        let checking = false;
        const timer = runId ? setInterval(() => {
          if (checking || cancellation.signal.aborted) return;
          checking = true;
          void run(async db => {
            const stop = (await db.query<{ stop: boolean }>("select app.registered_discovery_cancelled() as stop")).rows[0]?.stop;
            const show = !stop && focus && (await db.query<{ show: boolean }>(
              "select app.consume_registered_browser_focus() as show")).rows[0]?.show;
            return { stop, show };
          })
            .then(async ({ stop, show }) => {
              if (stop) cancellation.abort();
              else if (show) await focus?.().catch(() => {});
            }, () => cancellation.abort())
            .finally(() => { checking = false; });
        }, 350) : null;
        let page: DiscoveryPage;
        let browserSlot: Awaited<ReturnType<typeof reserveBrowserSlot>> = null;
        try {
          if (browser) {
            browserSlot = await reserveBrowserSlot(pool);
            if (!browserSlot) throw new DiscoveryFeedError("browser_busy", 60);
          }
          const signal = browserSlot ? AbortSignal.any([cancellation.signal, browserSlot.signal]) : cancellation.signal;
          const key = JSON.stringify([adapter.id, adapter.catalogRevision, params.cycle, context.queryDigest.toString("hex"), context.cursor]);
          const previous = runId && !browser ? pages.get(key) : undefined;
          page = previous && previous.expires > Date.now() ? previous.page
            : await adapter.fetchPage(context.filters, context.cursor, signal, browser);
          signal.throwIfAborted();
          if (runId && !browser) {
            pages.set(key, { page, expires: Date.now() + 60_000 });
            if (pages.size > 8) pages.delete(pages.keys().next().value!);
          }
        } finally {
          if (timer) clearInterval(timer);
          await browserSlot?.close();
        }
        if (page.nextCursor && page.nextCursor === context.cursor) throw new DiscoveryFeedError("invalid_feed_cursor", null);
        if (page.listings.length > 100) throw new DiscoveryFeedError("feed_page_too_large", null);
        if (page.diagnostics?.barrier) barrierReport = page.diagnostics;
        if (page.providerRetrySeconds !== undefined && page.diagnostics?.http_status === 429) {
          throttle = { report: page.diagnostics, seconds: page.providerRetrySeconds };
        }
        const { observations, duplicates, rejected } = normalizeDiscoveryBatch(adapter.platform, page.listings);
        const args = [context.queryDigest, context.version, page.nextCursor, JSON.stringify(observations)];
        if (runId) {
          const saved = await run(async db => {
            if (page.diagnostics && !await recordDiagnostics(db, page.diagnostics)) return false;
            if (throttle) {
              if (!await saveThrottle(db, throttle.seconds)) return false;
              if (!observations.length) {
                const ended = await db.query<{saved:boolean}>(
                  "select app.set_registered_discovery_failure('provider_throttled',null) as saved",
                );
                if (!ended.rows[0]?.saved) return false;
                return (await db.query<{saved:boolean}>("select app.finish_job($1,$2,'provider_throttled',null) as saved",
                  [job.job_id,job.lease_token])).rows[0]?.saved === true;
              }
            }
            return (await db.query<{ saved: boolean }>(
              "select app.apply_registered_discovery_page($1,$2,$3,$4::jsonb,$5,$6) as saved",
              [...args, duplicates, rejected + (page.diagnostics?.skipped ?? 0)],
            )).rows[0]?.saved === true;
          });
          if (!saved) {
            if (throttle) await finish("provider_throttled", null, throttle.report, throttle.seconds);
            else await finish(barrierReport?.barrier ?? "discovery_admission_changed", null, barrierReport);
          }
        } else {
          await run(db => db.query("select app.apply_discovery_page($1,$2,$3,$4::jsonb)", args));
        }
      } catch (error) {
        if (throttle) await finish("provider_throttled", null, throttle.report, throttle.seconds);
        else if (barrierReport?.barrier) await finish(barrierReport.barrier, null, barrierReport);
        else if (error instanceof DiscoveryFeedError) await finish(error.code, error.retrySeconds, error.diagnostics);
        else if (error instanceof DOMException && error.name === "AbortError") await finish("discovery_cancelled", null);
        else await finish("discovery_retry", 30);
      }
      return true;
    },
  };
}
