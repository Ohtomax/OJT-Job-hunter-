import { load } from "cheerio";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";
import type { AlertEnvelope } from "./alert-spool.js";
import { postingLink } from "./employer-board.js";
import { advertisedBudget, knownDate, leadDigest, sealLeadItem } from "./lead-alert.js";
import { DiscoveryFeedError } from "./licensed-json-feed.js";

type ProjectCard = { title: string; description: string; link: string; status: string; kind: string;
  budget: string; skills: string; posted: string; deadline: string };

function htmlCards(body: string): ProjectCard[] {
  const $ = load(body);
  $("script,style,img,iframe,object,template").remove();
  return $("[data-project], .project-digest-card").toArray().map(element => {
    const card = $(element);
    const project = card.find("a.project-title, .project-title a").first();
    return {
      title: project.text(), link: project.attr("href") ?? "", description: card.find(".project-description").first().text(),
      status: card.find(".project-status").first().text(), kind: card.attr("data-kind") ?? "",
      budget: card.find(".project-budget").first().text(), skills: card.find(".project-skills").first().text(),
      posted: card.find("time.project-published").first().attr("datetime") ?? "",
      deadline: card.find("time.project-deadline").first().attr("datetime") ?? "",
    };
  });
}

function textCards(body: string): ProjectCard[] {
  return body.split(/^\s*---+\s*$/m).filter(block => block.trim()).map(block => {
    const fields = new Map<string, string>();
    for (const line of block.split(/\r?\n/)) {
      const field = line.match(/^(Title|Project|Description|Link|Status|Kind|Budget|Skills|Posted|Deadline):\s*(.+)$/i);
      if (field) fields.set(field[1].toLowerCase(), field[2]);
    }
    return {
      title: fields.get("title") ?? fields.get("project") ?? "",
      description: fields.get("description") ?? "", link: fields.get("link") ?? "", status: fields.get("status") ?? "",
      kind: fields.get("kind") ?? "", budget: fields.get("budget") ?? "", skills: fields.get("skills") ?? "",
      posted: fields.get("posted") ?? "", deadline: fields.get("deadline") ?? "",
    };
  });
}

export function parseFreelancerNewsletter(policy: SourcePolicy, envelope: AlertEnvelope, now = Date.now()) {
  if (policy.module !== "freelancer") throw new DiscoveryFeedError("alert_template_unsupported", null);
  const cards = envelope.format === "html" ? htmlCards(envelope.content) : textCards(envelope.content);
  return projectLeads(policy, cards, now);
}

export function projectLeads(policy: SourcePolicy, cards: ProjectCard[], now = Date.now()) {
  if (cards.length > 100) throw new DiscoveryFeedError("alert_item_limit", null);
  const entries = [];
  let incomplete = cards.length ? 0 : 1;
  let rejected = 0;
  for (const card of cards) {
    const status = card.status.trim().toLowerCase();
    const expires = knownDate(card.deadline);
    if (/\b(?:contest|profile)\b/i.test(card.kind) || /\b(?:closed|expired|awarded|withdrawn|cancelled|canceled)\b/i.test(status)
        || (expires && Date.parse(expires) <= now)) { rejected += 1; continue; }
    const title = card.title.trim();
    const excerpt = card.description.trim();
    if (!title || excerpt.length < 15 || !card.link.trim()) { incomplete += 1; continue; }
    const link = postingLink(policy, card.link.trim());
    const path = link && new URL(link).pathname;
    if (!link || !path || !/^\/projects\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(path) || title.length > 255) {
      rejected += 1;
      continue;
    }
    const project = path.match(/-(\d{2,})\/?$/)?.[1];
    const skills = [...new Set(card.skills.split(",").map(value => value.trim()).filter(value => value && value.length <= 120))].slice(0, 50);
    entries.push(sealLeadItem({
      identity_key: leadDigest(project ? `freelancer:${project}` : link), stable_id: Boolean(project), link,
      title, excerpt: excerpt.slice(0, 8000), skills, contact_instruction: "proposal",
      availability: status === "open" ? "open" : "unknown",
      posted_at: knownDate(card.posted), expires_at: expires, ...advertisedBudget(card.budget),
    }));
  }
  return { entries, incomplete, rejected };
}
