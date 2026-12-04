import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { RateStore } from "@ojt-job-hunter/server/redis-rate-store";
import { z } from "zod";
import { normalizeListings, registeredAdapter, type DiscoveryAdapter, type SearchFilters } from "../adapters/discovery-feed.js";
import { DiscoveryFeedError } from "../adapters/licensed-json-feed.js";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const payload = z.object({
  rule_id: z.uuid(), rule_version: z.int().positive(), adapter_id: registeredAdapter,
});

interface DiscoverLease extends JobLease { user_id: string; payload: unknown }

interface SearchRule {
  target_titles: string[];
  locations: string[];
  work_modes: string[];
  required_keywords: string[];
  excluded_keywords: string[];
}

export function createDiscoveryWorker(
  pool: Pick<Pool, "connect" | "query">, adapters: DiscoveryAdapter[], budgetStore?: RateStore,
) {
  const byId = new Map(adapters.map(adapter => [adapter.id, adapter]));

  return {
    async schedule() {
      const choices = [...byId.keys()];
      const { rows } = await pool.query<{ count: number }>("select app.schedule_discovery($1) as count", [choices]);
      return rows[0]?.count ?? 0;
    },
    async runOne() {
      const { rows } = await pool.query<DiscoverLease>("select * from app.claim_job('discover',90)");
      const job = rows[0];
      if (!job) return false;
      const run = leaseTransaction(pool, job);
      const finish = (errorCode: string | null, seconds: number | null) => run(db => db.query(
        "select app.finish_job($1,$2,$3,case when $4::double precision is null then null else clock_timestamp()+make_interval(secs=>$4) end)",
        [job.job_id, job.lease_token, errorCode, seconds],
      ));
      try {
        const data = payload.safeParse(job.payload);
        const adapter = data.success ? byId.get(data.data.adapter_id) : undefined;
        if (!data.success || !adapter) {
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
          const searchHash = createHash("sha256").update(JSON.stringify(filters)).digest();
          const checkpoint = (await db.query<{ version: string; cursor_value: string | null }>(
            `select version,cursor_value from app.discovery_cursors
             where user_id=$1 and rule_id=$2 and rule_version=$3 and adapter_id=$4 and query_digest=$5`,
            [job.user_id, params.rule_id, params.rule_version, adapter.id, searchHash],
          )).rows[0];
          return { filters, searchHash, version: checkpoint?.version ?? null, cursor: checkpoint?.cursor_value ?? null };
        });
        if (!context) {
          await finish(null, null);
          return true;
        }

        if (adapter.budget) {
          if (!budgetStore) throw new DiscoveryFeedError("provider_budget_unavailable", 30);
          const timeout = await budgetStore.retryAfter("discovery_provider", adapter.budget.key, adapter.budget.perMinute, 60_000);
          if (timeout > 0) {
            await run(db => db.query("select app.defer_discovery_budget($1)", [Math.min(300, timeout)]));
            return true;
          }
        }
        const page = await adapter.fetchPage(context.filters, context.cursor);
        if (page.nextCursor && page.nextCursor === context.cursor) throw new DiscoveryFeedError("invalid_feed_cursor", null);
        const observations = normalizeListings(adapter.platform, page.listings);
        await run(db => db.query(
          "select app.apply_discovery_page($1,$2,$3,$4::jsonb)",
          [context.searchHash, context.version, page.nextCursor, JSON.stringify(observations)],
        ));
      } catch (error) {
        if (error instanceof DiscoveryFeedError) await finish(error.code, error.retrySeconds);
        else await finish("discovery_retry", 30);
      }
      return true;
    },
  };
}
