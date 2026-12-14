import { createHash } from "node:crypto";
import { load, type CheerioAPI } from "cheerio";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import type { AlertEnvelope } from "./alert-spool.js";
import { normalizeDiscoveryBatch } from "./discovery-feed.js";
import { postingLink } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";

type Entry = { title: string; company: string; url: string; description: string; location: string; portal: string };
type Preview = { item_key: string; employer: string; title: string; link: string };
const supported = {
  linkedin: { card: "[data-linkedin-job], .job-alert-card", title: ".job-title", employer: ".company-name" },
  jobstreet: { card: "[data-jobstreet-ad], .saved-search-job", title: ".listing-title", employer: ".employer-name" },
};

function readMarkup(markup: string, platform: keyof typeof supported): Entry[] {
  const $: CheerioAPI = load(markup);
  $("script,style,img,iframe,object,template").remove();
  const selectors = supported[platform];
  return $(selectors.card).toArray().map(el => {
    const card = $(el);
    return {
      title: card.find(selectors.title).first().text(),
      company: card.find(selectors.employer).first().text(),
      url: card.find("a.listing-link, a.job-title, .job-title a, .listing-title a").first().attr("href") ?? "",
      description: card.find(".listing-description, .job-description").first().text(),
      location: card.find(".job-location").first().text(),
      portal: card.find("a.apply-link").first().attr("href") ?? "",
    };
  });
}

function readText(content: string): Entry[] {
  return content.split(/^\s*---+\s*$/m).filter(block => block.trim()).map(block => {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const match = line.match(/^(Title|Employer|Listing|Description|Location|Apply):\s*(.+)$/i);
      if (match) fields.set(match[1].toLowerCase(), match[2]);
    }
    return {
      title: fields.get("title") ?? "", company: fields.get("employer") ?? "", url: fields.get("listing") ?? "",
      description: fields.get("description") ?? "", location: fields.get("location") ?? "", portal: fields.get("apply") ?? "",
    };
  });
}

export function parseJobAlert(policy: SourcePolicy, envelope: AlertEnvelope) {
  const { platform } = policy;
  if (policy.module !== "jobs" || (platform !== "linkedin" && platform !== "jobstreet")) {
    throw new DiscoveryFeedError("alert_template_unsupported", null);
  }
  const items = envelope.format === "html" ? readMarkup(envelope.content, platform) : readText(envelope.content);
  if (items.length > 100) throw new DiscoveryFeedError("alert_item_limit", null);
  const listings: unknown[] = [];
  const previews = new Map<string, Preview>();
  let skipped = items.length ? 0 : 1;
  let rejected = 0;
  let duplicates = 0;
  const complete = new Set<string>();
  for (const item of items) {
    const link = postingLink(policy, item.url.trim());
    const title = item.title.trim();
    const company = item.company.trim();
    if (!link || !title || !company) {
      if (item.url && !link) rejected += 1;
      else skipped += 1;
      continue;
    }
    const key = createHash("sha256").update(link).digest("hex");
    const description = item.description.trim();
    if (description.length < 30 || !/\b(required skills?|requirements|qualifications|must have)\b/i.test(description)) {
      if (previews.has(key) || complete.has(key)) duplicates += 1;
      else previews.set(key, { item_key: key, employer: company.slice(0, 255), title: title.slice(0, 255), link });
      continue;
    }
    if (complete.has(key)) { duplicates += 1; continue; }
    if (previews.delete(key)) duplicates += 1;
    complete.add(key);
    listings.push({
      listing_id: key, company, title, listing_url: link, description: description.slice(0, 100_000),
      location: item.location.trim().slice(0, 255) || undefined,
      portal_url: postingLink(policy, item.portal.trim()),
    });
  }
  const normalized = normalizeDiscoveryBatch(platform, listings);
  return { observations: normalized.observations, previews: Array.from(previews.values()), skipped,
    rejected: rejected + normalized.rejected, duplicates: duplicates + normalized.duplicates };
}
