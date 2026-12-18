import { load } from "cheerio";
import { facebookGroupRoot, freelancerIndex, type SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import { registerSources } from "./source-registry.js";
import { leadDigest } from "./lead-alert.js";
import { renderPage } from "./browser-discovery.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { postingLink } from "./employer-board.js";
import { projectLeads } from "./freelancer-newsletter.js";
import { potentialWebRequest, employment } from "../lead-intent.js";
import { groupLead } from "./facebook-group-alert.js";

export function leadPageSource(root = freelancerIndex) {
  const project = root === freelancerIndex;
  if (!project && facebookGroupRoot(root) !== root) throw new Error("Invalid group page.");
  const { origin, pathname: path } = new URL(root);
  const group = path.split("/")[2];
  const module = project ? "freelancer" : "facebook";
  return registerSources([{
    id: project ? "freelancer_web" : "fb_" + leadDigest(root).slice(0, 40),
    module, platform: module, name: project ? "Freelancer · Web development" : "Facebook · " + group,
    scope: root, method: "browser", simulated: false, parser_version: project ? "freelancer_page_v2" : "facebook_page_v1",
    territory: "Global", permission_reference: "Local owner confirmation for this public page",
    reviewed_at: "2026-12-17T00:00:00+08:00", permitted_fields: ["identity", "title", "link", "description",
      "budget", "skills", "contact_instructions", "dates", "availability"],
    requests_per_minute: 1, retention_days: 7, targets: [{ origin, path }],
    links: (project ? ["/projects"] : [path + "posts", path + "permalink"]).map(path_prefix => ({ origin, path_prefix })),
  }], () => undefined)[0];
}

const clean = (text: string) => text.replace(/\s+/g, " ").trim();
const unavailable = () => new DiscoveryFeedError("browser_layout_unavailable", null);

export function parseLeadPage(policy: SourcePolicy, html: string) {
  if (html.length > 2_097_152 || policy.method !== "browser" || policy.module === "jobs") throw unavailable();
  const $ = load(html);
  $("script,style,noscript,template,iframe,object,img,svg").remove();
  if ($('input[type="password"],form[action*="/login"]').length) throw new DiscoveryFeedError("browser_login_required", null);
  if ($('[id*="captcha"],[class*="captcha"],#challenge-form').length || /just a moment|security check/i.test($("title").text())) {
    throw new DiscoveryFeedError("browser_challenge", null);
  }
  if (policy.module === "freelancer") {
    const cards = $(".JobSearchCard-item").toArray();
    if (!cards.length || cards.length > 100) throw unavailable();
    let rejected = 0;
    const projects = cards.flatMap(element => {
      const card = $(element);
      const anchor = card.find("a.JobSearchCard-primary-heading-link").first();
      const title = clean(anchor.text());
      const description = clean(card.find(".JobSearchCard-primary-description").first().text())
        .replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[address omitted]");
      if (employment.test(title + " " + description)) { rejected++; return []; }
      const status = clean(card.attr("data-project-status") ?? "").toLowerCase();
      if (["closed", "expired", "awarded", "withdrawn", "cancelled", "canceled"].includes(status)) {
        rejected++;
        return [];
      }
      const href = anchor.attr("href") ?? "";
      const link = href.startsWith("/projects/") ? policy.targets[0].origin + href : href;
      return [{ title, description, link, kind: "", status: status === "open" ? status : "", posted: "", deadline: "",
        skills: card.find(".JobSearchCard-primary-tagsLink").toArray().map(tag => clean($(tag).text())).join(","),
        // An average bid is not a buyer's budget.
        budget: clean(card.find("[data-project-budget]").first().text()) }];
    });
    const result = projectLeads(policy, projects);
    if (projects.length && !result.entries.length) throw unavailable();
    return { ...result, rejected: result.rejected + rejected };
  }
  const posts = $('[role="feed"] [role="article"]').filter((_i, node) => !$(node).parents('[role="article"]').length).toArray();
  if (!posts.length || posts.length > 100) throw unavailable();
  const group = policy.targets[0].path.split("/")[2];
  let incomplete = 0;
  let rejected = 0;
  const entries = posts.flatMap(node => {
    const article = $(node);
    article.find('[role="article"]').remove();
    const excerpt = clean(article.find('[data-ad-preview="message"],[data-ad-comet-preview="message"]').first().text());
    const links = new Map<string, string>();
    for (const a of article.find("a[href]").toArray()) {
      const href = $(a).attr("href")!;
      const link = postingLink(policy, href.startsWith("/groups/") ? policy.targets[0].origin + href : href);
      const id = link?.match(/\/(?:permalink|posts)\/(\d{1,32})\/?$/)?.[1];
      if (id && link) links.set(id, link);
    }
    if (excerpt.length < 12 || links.size !== 1) { incomplete++; return []; }
    if (!potentialWebRequest(excerpt)) { rejected++; return []; }
    const [[postId, link]] = links;
    return groupLead(group, { link, postId, excerpt, posted: "", receivedAt: new Date().toISOString() }).entries;
  });
  if (incomplete === posts.length) throw unavailable();
  return { entries, incomplete, rejected };
}

export function scanLeadPage(policy: SourcePolicy, options: Parameters<typeof renderPage>[1]) {
  const registered = leadPageSource(policy.scope).policy;
  if (registered.id !== policy.id || registered.module !== policy.module) throw unavailable();
  return renderPage(registered, options, async page => {
    await page.locator('.JobSearchCard-item, [role="feed"] [role="article"], input[type="password"], #challenge-form, [id*="captcha"]').first()
      .waitFor({ state: "attached", timeout: 6000 }).catch(() => {});
    return parseLeadPage(registered, await page.content());
  });
}
