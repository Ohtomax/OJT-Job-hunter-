import { createHash } from "node:crypto";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { z } from "zod";
import type { DiscoveryAdapter } from "./discovery-feed.js";
import { boardBudget, boardPageSize, boardUrl, descriptionText, parseBoardJson, postingLink, type SourceReader } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { createSourceReader } from "./source-http.js";

const snapshotSchema = z.object({
  jobs: z.array(z.unknown()).max(5_000),
  meta: z.object({ total: z.int().min(0) }).optional(),
});
const publicationDate = z.iso.datetime({ offset: true });
const posting = z.object({
  id: z.int().positive(),
  title: z.string().trim().min(1).max(255),
  content: z.string().max(100_000).nullish(),
  location: z.object({ name: z.string().max(255).nullish() }).nullish(),
  absolute_url: z.string().max(4096),
  first_published: z.string().max(80).nullish(),
});

export function createGreenhouseAdapter(policy: SourcePolicy, read: SourceReader = createSourceReader()): DiscoveryAdapter {
  const endpoint = boardUrl(policy);
  if (policy.platform !== "greenhouse" || endpoint.hostname !== "boards-api.greenhouse.io"
      || !/^\/v1\/boards\/[a-z0-9_-]+\/jobs$/.test(endpoint.pathname)) {
    throw new Error("The Greenhouse source does not specify a supported public board.");
  }
  endpoint.searchParams.set("content", "true");
  return {
    id: policy.id, platform: policy.platform, budget: boardBudget(endpoint, policy),
    async fetchPage(_filters, cursor, signal) {
      const checkpoint = cursor?.match(/^([a-f\d]{64}):(\d{1,4})$/);
      const offset = checkpoint ? Number(checkpoint[2]) : 0;
      if (cursor !== null && (!checkpoint || offset === 0 || offset % boardPageSize !== 0)) {
        throw new DiscoveryFeedError("invalid_feed_cursor", null);
      }
      const decoded = parseBoardJson(await read(policy.targets, endpoint, "application/json", signal));
      const snapshot = snapshotSchema.safeParse(decoded);
      if (!snapshot.success || (snapshot.data.meta && snapshot.data.meta.total !== snapshot.data.jobs.length)) {
        throw new DiscoveryFeedError("invalid_feed", null);
      }
      const ordered = snapshot.data.jobs.map(raw => {
        const parsed = posting.safeParse(raw);
        return parsed.success ? parsed.data : null;
      }).sort((left, right) => (left?.id ?? Infinity) - (right?.id ?? Infinity));
      const digest = createHash("sha256").update(JSON.stringify(ordered)).digest("hex");
      const start = checkpoint?.[1] === digest ? offset : 0;
      if (start > 0 && start >= ordered.length) throw new DiscoveryFeedError("invalid_feed_cursor", null);
      const listings = ordered.slice(start, start + boardPageSize).map(row => {
        if (!row) return null;
        const link = postingLink(policy, row.absolute_url);
        if (!link) return null;
        const description = descriptionText(row.content ?? "");
        const plain = /^<\/?[a-z][^>]*>/i.test(description.trimStart()) ? descriptionText(description) : description;
        return {
          listing_id: String(row.id), listing_url: link, portal_url: link,
          company: policy.name, title: row.title, description: plain, location: row.location?.name,
          posted_at: publicationDate.safeParse(row.first_published).success ? row.first_published : undefined,
          availability: "open",
        };
      });
      if (listings.length && listings.every(item => item === null)) throw new DiscoveryFeedError("invalid_feed", null);
      const next = start + boardPageSize;
      return { listings, nextCursor: next < ordered.length ? `${digest}:${next}` : null };
    },
  };
}
