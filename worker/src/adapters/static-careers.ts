import { createHash } from "node:crypto";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { load } from "cheerio";
import type { DiscoveryAdapter } from "./discovery-feed.js";
import { boardBudget, boardPageSize, postingLink, type SourceReader } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { createSourceReader } from "./source-http.js";

export function extractCareerListings(policy: SourcePolicy, html: string) {
  if (Buffer.byteLength(html) > 2 * 1024 * 1024) throw new DiscoveryFeedError("feed_page_too_large", null);
  const $ = load(html);
  const board = $(".postings-wrapper");
  if (board.length !== 1) throw new DiscoveryFeedError("invalid_feed", null);
  board.find("script,style,template,iframe").remove();
  const cards = board.find(".posting");
  if (!cards.length && !board.find(".no-openings").length) throw new DiscoveryFeedError("invalid_feed", null);
  if (cards.length > 5_000) throw new DiscoveryFeedError("feed_page_too_large", null);
  const rows = cards.toArray().map(element => {
    const card = $(element);
    const posting = card.find("a.posting-title").first();
    const url = postingLink(policy, posting.attr("href") ?? "");
    const title = posting.find("h5").first().text().trim();
    const id = url && new URL(url).pathname.split("/").at(-1);
    if (!url || !id || !title || title.length > 255) return null;
    return {
      listing_id: id, listing_url: url, company: policy.name, title,
      description: card.find(".posting-description").first().text().trim().slice(0, 100_000),
      location: card.find(".posting-category.location").first().text().trim().slice(0, 255) || undefined,
      listing_is_apply_page: true, availability: "open",
    };
  });
  if (rows.length && rows.every(item => item === null)) throw new DiscoveryFeedError("invalid_feed", null);
  return rows;
}

export function createStaticCareersAdapter(policy: SourcePolicy, read: SourceReader = createSourceReader()): DiscoveryAdapter {
  const [target] = policy.targets;
  if (policy.method !== "html" || policy.platform !== "lever" || policy.targets.length !== 1
      || !["https://jobs.lever.co", "https://jobs.eu.lever.co"].includes(target.origin)
      || !/^\/[a-z0-9_-]+$/.test(target.path) || policy.requests_per_minute === undefined) {
    throw new Error("The static career source does not specify a supported public board.");
  }
  const url = new URL(target.path, target.origin);
  return {
    id: policy.id, platform: policy.platform, budget: boardBudget(url, policy),
    async fetchPage(_filters, cursor, signal) {
      const checkpoint = cursor?.match(/^([a-f\d]{64}):(\d{1,4})$/);
      const offset = checkpoint ? Number(checkpoint[2]) : 0;
      if (cursor !== null && (!checkpoint || offset === 0 || offset % boardPageSize !== 0)) {
        throw new DiscoveryFeedError("invalid_feed_cursor", null);
      }
      const rows = extractCareerListings(policy, await read(policy.targets, url, "text/html", signal))
        .sort((first, second) => (first?.listing_id ?? "~").localeCompare(second?.listing_id ?? "~", "en"));
      const digest = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
      const start = checkpoint?.[1] === digest ? offset : 0;
      if (start > 0 && start >= rows.length) throw new DiscoveryFeedError("invalid_feed_cursor", null);
      const next = start + boardPageSize;
      return { listings: rows.slice(start, next), nextCursor: next < rows.length ? `${digest}:${next}` : null };
    },
  };
}
