import { load } from "cheerio";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import type { AlertEnvelope } from "./alert-spool.js";
import { postingLink } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";

export type GroupPreview = { link: string; postId: string; excerpt: string; receivedAt: string; budgetText?: string };

export function inspectFacebookGroupPreview(policy: SourcePolicy, envelope: AlertEnvelope):
  { status: "usable"; preview: GroupPreview } | { status: "incomplete" | "rejected" } {
  const group = policy.alert_channel?.group;
  if (policy.module !== "facebook" || !group) throw new DiscoveryFeedError("alert_template_unsupported", null);
  let linkText = "";
  let excerpt = "";
  let budgetText: string | undefined;
  if (envelope.format === "html") {
    const $ = load(envelope.content);
    $("script,style,img,iframe,object,template").remove();
    const post = $("[data-group-post], .group-post-notification");
    if (post.length !== 1) return { status: "incomplete" };
    linkText = post.find("a.post-link").first().attr("href") ?? "";
    excerpt = post.find(".post-preview").first().text().trim();
    budgetText = post.find(".post-budget").first().text().trim() || undefined;
  } else {
    const fields = envelope.content.split(/\r?\n/);
    linkText = fields.find(line => /^Link:\s*/i.test(line))?.replace(/^Link:\s*/i, "").trim() ?? "";
    excerpt = fields.find(line => /^Preview:\s*/i.test(line))?.replace(/^Preview:\s*/i, "").trim() ?? "";
    budgetText = fields.find(line => /^Budget:\s*/i.test(line))?.replace(/^Budget:\s*/i, "").trim();
  }
  if (!linkText) return { status: "incomplete" };
  const link = postingLink(policy, linkText);
  if (!link) return { status: "rejected" };
  const parts = new URL(link).pathname.match(/^\/groups\/(\d{1,24})\/(?:posts|permalink)\/(\d{1,32})\/?$/);
  if (!parts || parts[1] !== group) return { status: "rejected" };
  if (excerpt.length < 12 || /^(someone|a member) posted(?: in .*)?[.!]?$/i.test(excerpt)) {
    return { status: "incomplete" };
  }
  return { status: "usable", preview: { link, postId: parts[2], excerpt: excerpt.slice(0, 8_000),
    receivedAt: envelope.received_at, budgetText } };
}
