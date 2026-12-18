import { z } from "zod";
import { platformKey, registeredAdapter, type BoardDiagnostics, type DiscoveryAdapter } from "./discovery-feed.js";

const licensedFeed = z.strictObject({
  id: registeredAdapter, platform: platformKey,
  endpoint: z.url({ protocol: /^https$/ }).refine(value => {
    const url = new URL(value);
    return !url.username && !url.password && !url.hash;
  }),
  allowed_origin: z.url({ protocol: /^https$/ }),
  authorization_record: z.string().trim().min(1).max(500),
  authorization_until: z.iso.datetime({ offset: true }).optional(),
  rate_key: registeredAdapter, requests_per_minute: z.int().min(1).max(600),
  bearer_token: z.string().min(1).optional(),
}).refine(row => new URL(row.endpoint).origin === row.allowed_origin);

const manifest = z.strictObject({ adapters: z.array(licensedFeed).min(1).max(20) }).refine(
  ({ adapters }) => new Set(adapters.map(row => row.id)).size === adapters.length
    && adapters.every(row => adapters.filter(other => other.rate_key === row.rate_key)
      .every(other => other.requests_per_minute === row.requests_per_minute)),
);
const feedResponse = z.object({ listings: z.array(z.unknown()).max(100), next_cursor: z.string().min(1).max(4096).nullable() });
const maximumFeedBytes = 2 * 1024 * 1024;

export class DiscoveryFeedError extends Error {
  diagnostics?: BoardDiagnostics;
  httpStatus?: number;
  constructor(readonly code: string, readonly retrySeconds: number | null) { super(code); }
}

export function retryAfter(value: string | null): number {
  if (!value) return 60;
  const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000);
  return Number.isSafeInteger(seconds) && seconds > 0 ? seconds : 60;
}

async function readPage(response: Response) {
  const reader = response.body?.getReader();
  if (!reader) throw new DiscoveryFeedError("invalid_feed", null);
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) break;
      bytes += item.value.length;
      if (bytes > maximumFeedBytes) throw new DiscoveryFeedError("feed_page_too_large", null);
      text += decoder.decode(item.value, { stream: true });
    }
    const page = feedResponse.safeParse(JSON.parse(text + decoder.decode()) as unknown);
    if (!page.success) throw new DiscoveryFeedError("invalid_feed", null);
    return { listings: page.data.listings, nextCursor: page.data.next_cursor };
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function createLicensedFeeds(input: unknown): DiscoveryAdapter[] {
  const approved = manifest.safeParse(input);
  if (!approved.success) throw new Error("The authorized discovery feed manifest is invalid.");
  return approved.data.adapters.map(row => ({
    id: row.id,
    platform: row.platform,
    budget: { key: row.rate_key, perMinute: row.requests_per_minute },
    async fetchPage(filters, cursor) {
      if (row.authorization_until && Date.parse(row.authorization_until) <= Date.now()) {
        throw new DiscoveryFeedError("source_authorization_expired", null);
      }
      const url = new URL(row.endpoint);
      url.searchParams.set("titles", JSON.stringify(filters.titles));
      url.searchParams.set("locations", JSON.stringify(filters.locations));
      url.searchParams.set("work_modes", JSON.stringify(filters.workModes));
      url.searchParams.set("required_keywords", JSON.stringify(filters.requiredKeywords));
      url.searchParams.set("excluded_keywords", JSON.stringify(filters.excludedKeywords));
      if (cursor) url.searchParams.set("cursor", cursor);
      else url.searchParams.delete("cursor");
      const response = await fetch(url, {
        headers: { Accept: "application/json", ...(row.bearer_token && { Authorization: `Bearer ${row.bearer_token}` }) },
        redirect: "error", signal: AbortSignal.timeout(15_000),
      });
      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 429) throw new DiscoveryFeedError("provider_throttled", retryAfter(response.headers.get("Retry-After")));
        if (response.status === 401 || response.status === 403) throw new DiscoveryFeedError("provider_authorization_required", null);
        throw new DiscoveryFeedError("provider_unavailable", 60);
      }
      return readPage(response);
    },
  }));
}
