import { load } from "cheerio";
import type { Page } from "playwright-core";
import { normalizePhrase } from "@ojt-job-hunter/domain";
import { directJobLink, jobSearchPages, type SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { renderPage } from "./browser-discovery.js";
import type { DiscoveryAdapter } from "./discovery-feed.js";
import { descriptionText, type SourceReader } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { openMacBrowser } from "./mac-browser.js";
import { createSourceReader } from "./source-http.js";

type Board = typeof jobSearchPages[number];
type Card = { title: string; company: string; link: string; location: string };
const layoutError = () => new DiscoveryFeedError("browser_layout_unavailable", null);
const clean = (text: string) => text.replace(/\s+/gu, " ").trim();
const partTime = /\bpart[\s-]?time\b/i;
const negative = /\b(?:full[\s-]?time only|(?:no|not)(?: a)? part[\s-]?time|internships?|interns?|ojt)\b/i;
const webTitle = /\b(?:web(?:site)?|front ?end|back ?end|full ?stack|wordpress|shopify|react|laravel|php|javascript)\b.*\b(?:developers?|engineers?|programmers?)\b/i;

export const jobSearchCatalog = jobSearchPages.map(board => {
  const url = new URL(board.index);
  return {
    id: board.id, platform: board.platform, module: "jobs", method: "browser", simulated: false,
    name: board.name + " · Part-time web developers",
    scope: "Philippines · First results page and up to 8 public job descriptions per scan",
    territory: "PH", reviewed_at: "2026-12-17T00:00:00+08:00", parser_version: "ph_web_v1",
    permission_reference: "Owner-confirmed platform permission for public PH web developer searches",
    permitted_fields: ["identity", "title", "link", "description", "location", "work_mode", "availability"],
    retention_days: 90, requests_per_minute: 9,
    targets: [{ origin: url.origin, path: url.pathname }],
    links: [{ origin: url.origin, path_prefix: board.prefix }],
  };
});

function documentFor(html: string, publicContent: string) {
  if (Buffer.byteLength(html) > 2_097_152) throw new DiscoveryFeedError("feed_page_too_large", null);
  const $ = load(html);
  $("script,style,template,noscript,iframe,object,svg,img").remove();
  if ($("#challenge-form, #captcha, [data-sitekey]").length ||
      /just a moment|security check|access denied|unusual activity|verify you are human/i.test($("title").text())) {
    throw new DiscoveryFeedError("browser_challenge", null);
  }
  // A public index can include an optional sign-in form alongside readable cards.
  if (/^(sign in|log in|join linkedin|linkedin login)/i.test(clean($("title").text()))
      || $(".authwall, #authwall").length
      || ($('input[type="password"], form[action*="/login"]').length && !clean($(publicContent).text()))) {
    throw new DiscoveryFeedError("browser_login_required", null);
  }
  return $;
}

function parseIndex(board: Board, html: string) {
  const linkedin = board.platform === "linkedin";
  const selector = linkedin ? ".jobs-search__results-list .base-search-card" : 'article[data-job-id], article[data-automation="normalJob"]';
  const $ = documentFor(html, selector);
  const nodes = $(selector);
  if (nodes.length > 100) throw new DiscoveryFeedError("feed_page_too_large", null);
  if (!nodes.length) {
    if ($('.jobs-search-no-results-banner, [data-automation="noResults"], [data-automation="noSearchResults"]').length) return [];
    throw layoutError();
  }
  const cards = new Map<string, Card>();
  for (const node of nodes.toArray()) {
    const card = $(node);
    const title = clean(card.find(linkedin ? ".base-search-card__title" : '[data-automation="jobTitle"]').first().text());
    const company = clean(card.find(linkedin ? ".base-search-card__subtitle" : '[data-automation="jobCompany"]').first().text());
    const href = card.find(linkedin ? "a.base-card__full-link" : 'a[data-automation="jobTitle"]').first().attr("href") ?? "";
    const link = directJobLink(board.platform, href.startsWith("/") ? new URL(board.index).origin + href : href);
    if (!link || !title || !company || title.length > 255 || company.length > 255) continue;
    const location = clean(card.find(linkedin ? ".job-search-card__location" : '[data-automation="jobLocation"]').first().text());
    cards.set(link, { title, company, location, link });
  }
  if (!cards.size) throw layoutError();
  return [...cards.values()].filter(card => webTitle.test(normalizePhrase(card.title)) && !negative.test(card.title));
}

function parsePosting(board: Board, card: Card, html: string) {
  const linkedin = board.platform === "linkedin";
  const selector = linkedin ? ".show-more-less-html__markup" : '[data-automation="jobAdDetails"]';
  const $ = documentFor(html, selector);
  if ($('.closed-job, .closed-job-banner, [data-automation="expiredJob"]').length ||
      /no longer accepting applications|this job has expired/i.test($("body").text())) return;
  const title = clean($(linkedin ? ".top-card-layout__title" : '[data-automation="job-detail-title"]').first().text());
  const company = clean($(linkedin ? ".topcard__org-name-link" : '[data-automation="advertiser-name"]').first().text());
  const canonical = $('link[rel="canonical"]').attr("href");
  if ((canonical && directJobLink(board.platform, canonical) !== card.link)
      || (title && normalizePhrase(title) !== normalizePhrase(card.title))
      || (company && normalizePhrase(company) !== normalizePhrase(card.company))) return;
  const body = $(selector).first();
  if (!body.length || !clean(body.text())) throw layoutError();
  const terms = clean($(linkedin ? ".description__job-criteria-item" : '[data-automation="job-detail-work-type"]').text());
  const text = descriptionText(body.html() ?? "").replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[address omitted]")
    .replace(/https?:\/\/\S+/gi, "[link omitted]").replace(/\+?\d(?:[ ().-]*\d){8,}/g, "[number omitted]");
  const evidence = [card.title, terms, text].join("\n");
  if (!partTime.test(evidence) || negative.test(evidence) || /\bfull[\s-]?time\b/i.test(terms)) return;
  const arrangement = clean($('[data-automation="job-detail-location"], .topcard__flavor--bullet').first().text());
  const mode = /\bhybrid\b/i.test(arrangement) ? "hybrid" : /\bremote\b/i.test(arrangement) ? "remote"
    : /\bon[ -]?site\b/i.test(arrangement) ? "onsite" : null;
  return {
    listing_id: card.link.split("/").at(-1), listing_url: card.link, listing_is_apply_page: true,
    title: card.title, company: card.company, location: card.location || null, work_mode: mode,
    description: (partTime.test(terms) ? "Part time\n" : "") + text, availability: "open",
  };
}

// Display the document already fetched by the confined reader. Only the main
// frame can consume it, once. All other traffic stays on renderPage's deny path.
async function showPosting(page: Page, url: URL, html: string, signal: AbortSignal) {
  signal.throwIfAborted();
  await page.route(url.href, route => {
    const request = route.request();
    if (signal.aborted || request.frame() !== page.mainFrame() || !request.isNavigationRequest()
        || request.method() !== "GET" || request.url() !== url.href) return route.abort();
    return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8", body: html, headers: {
      "Content-Security-Policy": "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox",
      "Cache-Control": "no-store",
    } });
  }, { times: 1 });
  await page.goto(url.href, { waitUntil: "domcontentloaded", timeout: 5_000 });
  signal.throwIfAborted();
  if (page.url() !== url.href) throw layoutError();
}

export function createJobSearchAdapter(policy: SourcePolicy, read: SourceReader = createSourceReader(),
  launch: typeof openMacBrowser = mode => openMacBrowser(mode, process.env.OJT_DISCOVERY_BROWSER_PATH || undefined),
): DiscoveryAdapter {
  const board = jobSearchPages.find(entry => entry.id === policy.id && entry.platform === policy.platform);
  if (!board || policy.simulated || policy.method !== "browser") throw layoutError();
  const index = new URL(board.index);
  return {
    id: policy.id, platform: board.platform, usesBrowser: true,
    // A single reservation covers this bounded group of sequential reads.
    budget: { key: index.hostname, perMinute: 1 },
    async fetchPage(_filters, cursor, signal, browser) {
      if (cursor !== null) throw new DiscoveryFeedError("invalid_feed_cursor", null);
      if (!browser) throw new DiscoveryFeedError("browser_control_unavailable", null);
      const timeout = AbortSignal.timeout(45_000);
      const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
      return renderPage(policy, {
        read, signal: stop, mode: browser.mode, onWindow: browser.attach,
        launch,
      }, async page => {
        const cards = parseIndex(board, await page.content());
        const closed = new AbortController();
        page.once("close", () => closed.abort(new DiscoveryFeedError("browser_closed", null)));
        const active = AbortSignal.any([stop, closed.signal]);
        const listings = [];
        for (const card of cards.slice(0, 8)) {
          active.throwIfAborted();
          const url = new URL(card.link);
          if (url.origin !== index.origin || directJobLink(board.platform, url.href) !== url.href) throw layoutError();
          const html = await read([{ origin: url.origin, path: url.pathname }], url, "text/html", active);
          active.throwIfAborted();
          const listing = parsePosting(board, card, html);
          if (browser.mode === "visible") await showPosting(page, url, html, active);
          if (listing) listings.push(listing);
        }
        return { listings, nextCursor: null };
      });
    },
  };
}
