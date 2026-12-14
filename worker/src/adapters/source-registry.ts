import { createHash } from "node:crypto";
import { parseSourceCatalog, type SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import type { Pool } from "pg";
import type { DiscoveryAdapter } from "./discovery-feed.js";

export function registerSources(
  catalog: unknown,
  build: (source: SourcePolicy) => DiscoveryAdapter | undefined,
  reservedIds: Iterable<string> = [],
) {
  return parseSourceCatalog(catalog, reservedIds).map(policy => {
    const catalogRevision = createHash("sha256").update(JSON.stringify(policy)).digest("hex");
    const adapter = build(policy);
    if (adapter && (adapter.id !== policy.id || adapter.platform !== policy.platform)) {
      throw new Error("The discovery adapter does not match its policy.");
    }
    return { policy, catalogRevision, adapter: adapter ? { ...adapter, catalogRevision } : undefined };
  });
}

export type SourceRegistration = ReturnType<typeof registerSources>[number];

export async function syncSourceCatalog(
  pool: Pick<Pool, "query">, registered: SourceRegistration[],
) {
  const records = registered.map(({ policy, catalogRevision }) => ({
    id: policy.id, module: policy.module, platform: policy.platform, name: policy.name, scope: policy.scope,
    method: policy.method, simulated: policy.simulated, reviewed_at: policy.reviewed_at, expires_at: policy.expires_at,
    catalog_revision: catalogRevision,
  }));
  await pool.query("select app.sync_discovery_catalog($1::jsonb)", [JSON.stringify(records)]);
}
