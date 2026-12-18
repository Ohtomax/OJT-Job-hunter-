import { createHash } from "node:crypto";
import { load, type CheerioAPI } from "cheerio";
import { directJobLink, type SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import type { AlertEnvelope } from "./alert-spool.js";
import { normalizeDiscoveryBatch } from "./discovery-feed.js";
import { jobWorkMode } from "./job-evidence.js";
import { postingLink } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";

type Entry = { title: string; company: string; url: string; description: string; location: string; portal: string };
type Preview = { item_key: string; employer: string; title: string; link: string };
const supported = {
  linkedin: { card: "[data-linkedin-job], .job-alert-card", title: ".job-title", employer: ".company-name" },
  jobstreet: { card: "[data-jobstreet-ad], .saved-search-job", title: ".listing-title", employer: ".employer-name" },
};

function readMarkup(markup: string, platform: keyof typeof supported, mail = false): Entry[] {
  const $: CheerioAPI = load(markup);
  $("script,style,img,iframe,object,template").remove();
  const selectors = supported[platform];
  if (mail && ($(selectors.card).length > 100 || $("a[href]").length > 500 || $("*").length > 15000)) {
    throw new DiscoveryFeedError("alert_item_limit", null);
  }
  const cards = $(selectors.card).toArray().flatMap(el => {
    const card = $(el);
    if (mail) {
      const links = card.find("a[href]").toArray().map(link => directJobLink(platform, $(link).attr("href") ?? ""));
      if (new Set(links.filter(Boolean)).size > 1 || card.find(selectors.card).length) return [];
    }
    return {
      title: card.find(selectors.title).first().text(),
      company: card.find(selectors.employer).first().text(),
      url: card.find("a.listing-link, a.job-title, .job-title a, a.listing-title, .listing-title a").first().attr("href") ?? "",
      description: card.find(".listing-description, .job-description").first().text(),
      location: card.find(".job-location").first().text(),
      portal: card.find("a.apply-link").first().attr("href") ?? "",
    };
  });
  if (mail) {
    // Real digests often use nested layout tables instead of named cards.
    // Never combine an employer or description from a different vacancy.
    for (const anchor of $("a[href]").toArray()) {
      const url = directJobLink(platform, $(anchor).attr("href") ?? "");
      const title = $(anchor).text().trim().replace(/\s+/g, " ");
      if (!url || !title || /^(?:see|view|apply|open|save)\b/i.test(title) || $(anchor).closest(selectors.card).length) continue;
      for (const parent of $(anchor).parents("td,tr,div,li,section,article").slice(0, 6).toArray()) {
        const card = $(parent);
        if (card.find("a[href]").toArray().some(link => {
          const other = directJobLink(platform, $(link).attr("href") ?? "");
          return other && other !== url;
        })) break;
        const labels = card.find("p,span,td,div").toArray().filter(el => !$(el).children().length && !$(el).closest("a").length)
          .map(el => $(el).text().trim().replace(/\s+/g, " "));
        const detail = labels.map(line => /^(.{2,120}) [·•] (.{2,120})$/u.exec(line)).find(Boolean);
        const company = card.find(".company-name,.employer-name,[data-automation='jobCompany'],.job-card-container__company-name").first().text()
          || labels.map(line => line.match(/^(?:Company|Employer):\s+(.+)$/i)?.[1]).find(Boolean) || detail?.[1];
        if (!company) continue;
        cards.push({ title, company, url, location: card.find(".job-location").first().text() || detail?.[2] || "",
          description: card.find(".job-description,.listing-description").first().text(), portal: "" });
        break;
      }
      if (cards.length > 100) break;
    }
  }
  return cards;
}

function readText(content: string): Entry[] {
  const entries: Entry[] = [];
  for (const block of content.split(/^[ \t]*---+[ \t]*\r?$/m)) {
    if (!block.trim()) continue;
    const fields = new Map<string, string>();
    let ambiguous = false;
    function finish() {
      if (entries.length >= 100) throw new DiscoveryFeedError("alert_item_limit", null);
      entries.push({
        title: fields.get("title") ?? "", company: fields.get("employer") ?? "",
        url: ambiguous ? "" : fields.get("listing") ?? "", description: fields.get("description") ?? "",
        location: fields.get("location") ?? "", portal: fields.get("apply") ?? "",
      });
      fields.clear();
      ambiguous = false;
    }
    for (const line of block.split(/\r?\n/)) {
      const match = line.match(/^(Title|Company|Employer|Listing|Description|Location|Apply):\s*(.*)$/i);
      if (!match) continue;
      const key = match[1].toLowerCase().replace(/^company$/, "employer");
      if (key === "title" && fields.has("title")) finish();
      if (fields.has(key) && fields.get(key) !== match[2]) ambiguous = true;
      fields.set(key, match[2]);
    }
    finish();
  }
  return entries;
}

function clean(value: string, max: number) {
  const text = value.normalize("NFKC").replace(/\s+/g, " ").trim();
  return text.length <= max && !/[@<>\p{Cc}\p{Cf}]|https?:|www\.|\d(?:[ ().-]*\d){7,}/iu.test(text) ? text : "";
}

// Reduce a trusted rule delivery to an inert, line-oriented listing fragment.
export function jobMailFragment(platform: keyof typeof supported, html: string, text: string) {
  const cards = html ? readMarkup(html, platform, true) : [];
  if (cards.length > 100) throw new DiscoveryFeedError("alert_item_limit", null);
  // Select one complete representation. Never merge fields across MIME alternatives.
  const entries = cards.some(card => directJobLink(platform, card.url.trim()) && clean(card.title,160) && clean(card.company,160))
    ? cards : readText(text);
  const fragments: string[] = [];
  for (const entry of entries) {
    const url = directJobLink(platform, entry.url.trim());
    const title = clean(entry.title, 160);
    const company = clean(entry.company, 160);
    if (!url || !title || !company) {
      fragments.push("Incomplete job notification");
      continue;
    }
    const description = clean(entry.description, 2000);
    const location = clean(entry.location, 160);
    const apply = directJobLink(platform, entry.portal.trim()) === url;
    fragments.push([`Title: ${title}`, `Employer: ${company}`, `Listing: ${url}`, ...(location ? ["Location: " + location] : []),
      ...(description ? ["Description: " + description] : []), ...(apply ? ["Apply: " + url] : [])].join("\n"));
  }
  return fragments.join("\n---\n") || "Incomplete job notification";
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
    const link = policy.simulated ? postingLink(policy, item.url.trim()) : directJobLink(platform, item.url.trim());
    // Revalidate at the consumer too, even after an authenticated handoff.
    const title = policy.simulated ? item.title.trim() : clean(item.title, 160);
    const company = policy.simulated ? item.company.trim() : clean(item.company, 160);
    if (!link || !title || !company) {
      if (item.url && !link) rejected += 1;
      else skipped += 1;
      continue;
    }
    const key = createHash("sha256").update(link).digest("hex");
    const description = policy.simulated ? item.description.trim() : clean(item.description, 2000);
    const location = policy.simulated ? item.location.trim().slice(0, 255) : clean(item.location, 160);
    if (description.length < 30 || !/\b(required skills?|requirements|qualifications|must have)\b/i.test(description)) {
      if (previews.has(key) || complete.has(key)) duplicates += 1;
      else previews.set(key, { item_key: key, employer: company.slice(0, 255), title: title.slice(0, 255), link });
      continue;
    }
    if (complete.has(key)) { duplicates += 1; continue; }
    if (previews.delete(key)) duplicates += 1;
    complete.add(key);
    listings.push({
      listing_id: key, company, title, listing_url: link,
      description: (policy.simulated ? description : description.replace(
        /([.!?]) +(?=(?:required skills?|requirements|qualifications|must have)\s*[:–-])/gi, "$1\n")).slice(0, 100_000),
      location: location || undefined,
      work_mode: policy.simulated ? null : jobWorkMode(title + " " + location, description),
      portal_url: policy.simulated ? postingLink(policy, item.portal.trim())
        : directJobLink(platform, item.portal.trim()) === link ? link : undefined,
    });
  }
  const normalized = normalizeDiscoveryBatch(platform, listings);
  return { observations: normalized.observations, previews: Array.from(previews.values()), skipped,
    rejected: rejected + normalized.rejected, duplicates: duplicates + normalized.duplicates };
}
