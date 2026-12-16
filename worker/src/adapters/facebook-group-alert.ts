import { load } from "cheerio";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import type { AlertEnvelope } from "./alert-spool.js";
import { postingLink } from "./employer-board.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";
import { advertisedBudget, knownDate, leadDigest, sealLeadItem } from "./lead-alert.js";

export type GroupPreview = { link: string; postId: string; excerpt: string; receivedAt: string; budgetText?: string; posted: string };

export function inspectFacebookGroupPreview(policy: SourcePolicy, envelope: AlertEnvelope):
  { status: "usable"; preview: GroupPreview } | { status: "incomplete" | "rejected" } {
  const group = policy.alert_channel?.group;
  if (policy.module !== "facebook" || !group) throw new DiscoveryFeedError("alert_template_unsupported", null);
  let linkText = "";
  let excerpt = "";
  let budgetText: string | undefined;
  let posted = "";
  if (envelope.format === "html") {
    const $ = load(envelope.content);
    $("script,style,img,iframe,object,template").remove();
    const post = $("[data-group-post], .group-post-notification");
    if (post.length !== 1) return { status: "incomplete" };
    linkText = post.find("a.post-link").first().attr("href") ?? "";
    excerpt = post.find(".post-preview").first().text().trim();
    budgetText = post.find(".post-budget").first().text().trim() || undefined;
    posted = post.find("time.posted").first().attr("datetime") ?? "";
  } else {
    const fields = envelope.content.split(/\r?\n/);
    linkText = fields.find(line => /^Link:\s*/i.test(line))?.replace(/^Link:\s*/i, "").trim() ?? "";
    excerpt = fields.find(line => /^Preview:\s*/i.test(line))?.replace(/^Preview:\s*/i, "").trim() ?? "";
    budgetText = fields.find(line => /^Budget:\s*/i.test(line))?.replace(/^Budget:\s*/i, "").trim();
    posted = fields.find(line => /^Posted:\s*/i.test(line))?.replace(/^Posted:\s*/i, "").trim() ?? "";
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
    receivedAt: envelope.received_at, budgetText, posted } };
}

const noPrivate = /\b(?:no (?:dms?|pms?|private messages?)|do not (?:dm|pm|message)|huwag (?:mag[- ]?)?(?:pm|dm))\b/i;
const publicOnly = /\b(?:comment(?:s)? only|comment below|comment lang|public replies? only)\b/i;
const invitePrivate = /\b(?:pm (?:me|portfolio|your)|dm (?:me|portfolio|your)|message me|send (?:a )?(?:private )?message|pm lang)\b/i;

export function parseFacebookGroupAlert(policy: SourcePolicy, envelope: AlertEnvelope) {
  const result = inspectFacebookGroupPreview(policy, envelope);
  if (result.status !== "usable") return { entries: [], incomplete: Number(result.status === "incomplete"),
    rejected: Number(result.status === "rejected") };
  return groupLead(policy.alert_channel!.group!, result.preview);
}

export function groupLead(group: string, preview: GroupPreview) {
  const excerpt = preview.excerpt.replace(/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/gi, "[address omitted]")
    .replace(/(?:\+63\s?)?\b09\d{9}\b/g, "[number omitted]");
  const title = excerpt.split(/\n|[!?]|\.(?=\s|$)/)[0].trim().slice(0, 100) || "Facebook group request";
  const publicReply = publicOnly.test(excerpt);
  const privateReply = invitePrivate.test(excerpt);
  const contact = privateReply && (publicReply || noPrivate.test(excerpt)) ? "blocked"
    : publicReply ? "public_reply" : noPrivate.test(excerpt) ? "blocked" : privateReply ? "private_reply" : "unspecified";
  const budget = preview.budgetText ?? excerpt.match(/\bbudget(?:\s*(?:is|of|around|:))?\s*([^\n]{1,80})/i)?.[1] ?? "";
  const boundedBudget = budget.split(/(?:\b(?:pm|dm|comment|contact)\b|[!;])/i)[0];
  return {
    entries: [sealLeadItem({
      identity_key: leadDigest(`facebook:${group}:${preview.postId}`),
      stable_id: true, link: preview.link, title,
      excerpt, skills: [], contact_instruction: contact,
      availability: "unknown", posted_at: knownDate(preview.posted), ...advertisedBudget(boundedBudget),
    })],
    incomplete: 0, rejected: 0,
  };
}
