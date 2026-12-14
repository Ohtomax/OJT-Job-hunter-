import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { z } from "zod";
import type { DiscoveryAdapter } from "./discovery-feed.js";
import { boardBudget, boardPageSize, boardUrl, descriptionText, parseBoardJson, postingLink, type SourceReader } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { createSourceReader } from "./source-http.js";

const posting = z.object({
  id: z.string().min(1).max(255),
  text: z.string().trim().min(1).max(255),
  categories: z.object({
    location: z.string().max(255).nullish(),
    allLocations: z.array(z.string().max(255)).max(100).nullish(),
  }).nullish(),
  workplaceType: z.string().max(50).nullish(),
  description: z.string().max(100_000).nullish(),
  descriptionPlain: z.string().max(100_000).nullish(),
  lists: z.array(z.object({ text: z.string().max(500), content: z.string().max(100_000) })).max(50).nullish(),
  additionalPlain: z.string().max(100_000).nullish(),
  hostedUrl: z.string().max(4096),
  applyUrl: z.string().max(4096).nullish(),
});
const envelope = z.array(z.unknown()).max(boardPageSize);

export function createLeverAdapter(policy: SourcePolicy, read: SourceReader = createSourceReader()): DiscoveryAdapter {
  const base = boardUrl(policy);
  if (policy.platform !== "lever" || !["api.lever.co", "api.eu.lever.co"].includes(base.hostname)
      || !/^\/v0\/postings\/[a-z0-9_-]+$/.test(base.pathname)) {
    throw new Error("The Lever source does not specify a supported public board.");
  }
  return {
    id: policy.id, platform: policy.platform, budget: boardBudget(base, policy),
    async fetchPage(_filters, cursor, signal) {
      const skip = cursor === null ? 0 : Number(cursor);
      if (!Number.isSafeInteger(skip) || skip < 0 || (cursor !== null && String(skip) !== cursor)
          || skip % boardPageSize !== 0) throw new DiscoveryFeedError("invalid_feed_cursor", null);
      const endpoint = new URL(base);
      endpoint.search = new URLSearchParams({ mode: "json", limit: String(boardPageSize), skip: String(skip) }).toString();
      const page = envelope.safeParse(parseBoardJson(await read(policy.targets, endpoint, "application/json", signal)));
      if (!page.success) throw new DiscoveryFeedError("invalid_feed", null);
      const listings = page.data.map(raw => {
        const parsed = posting.safeParse(raw);
        if (!parsed.success) return null;
        const row = parsed.data;
        const listingUrl = postingLink(policy, row.hostedUrl);
        if (!listingUrl) return null;
        const location = row.categories?.allLocations?.filter(Boolean).join(", ") || row.categories?.location;
        const workplace = row.workplaceType?.toLowerCase();
        const description = [
          row.descriptionPlain ?? descriptionText(row.description ?? ""),
          ...(row.lists ?? []).flatMap(list => [list.text, descriptionText(list.content)]),
          row.additionalPlain,
        ].filter(Boolean).join("\n").slice(0, 100_000);
        return {
          listing_id: row.id, listing_url: listingUrl, company: policy.name, title: row.text,
          description, location: location?.slice(0, 255),
          work_mode: workplace === "remote" || workplace === "onsite" || workplace === "hybrid" ? workplace : undefined,
          portal_url: row.applyUrl ? postingLink(policy, row.applyUrl) : undefined,
          listing_is_apply_page: true, availability: "open",
        };
      });
      if (listings.length && listings.every(item => item === null)) throw new DiscoveryFeedError("invalid_feed", null);
      return { listings, nextCursor: listings.length === boardPageSize ? String(skip + boardPageSize) : null };
    },
  };
}
