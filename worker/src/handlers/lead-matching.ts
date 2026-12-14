import { mentionsSkill, normalizePhrase } from "@ojt-job-hunter/domain";
import { decimalUnits, type LeadFilters, type LeadModule } from "@ojt-job-hunter/server/lead-input";

export type LeadEvidence = {
  module: LeadModule;
  title: string;
  excerpt: string | null;
  skills: string[];
  contact_instruction: "proposal" | "public_reply" | "private_reply" | "blocked" | "unspecified" | null;
  availability: "open" | "closed" | "unknown";
  expires_at: string | null;
  posted_at: string | null;
  budget_currency: string | null;
  budget_basis: "fixed" | "hourly" | null;
  budget_min: string | null;
  budget_max: string | null;
};
type Assessment = {
  decision: "matched" | "review" | "excluded"; priority: number; reasons: string[]; reviewFlags: string[];
  deliverable?: string;
};
type SuggestQuestion = (evidence: { excerpt: string; deliverable: string }) => Promise<string | null>;

const deliverables = /\b(booking (?:website|system)|online (?:store|shop)|website redesign|landing page|e-?commerce (?:site|website|store)|(?:wordpress|business|company) site|website|web site|web development)\b/i;
const buyer = /\b(looking for|need(?:s|ed)?|require(?:s|d)?|seeking|hiring (?:a |someone)|commission|help (?:with|build)|gusto kong|kailangan|lf|gagawa|pagawa|ipagawa|magpagawa|hanap)\b/i;
const promotion = /\b(gumagawa ako|gumagawa kami|i build websites|we build websites|website services for hire|pm for rates|available for hire|our website services)\b/i;
const employment = /\b(full[- ]time (?:employee|developer|designer)|hiring (?:a )?full[- ]time|send your (?:cv|résumé|resume)|salaried role|staff position)\b/i;
const details = /\b(booking|appointment|check(?:s)?out|payments?|catalog(?:ue)?|product page|cms|reservation|menu|booking engine)\b/i;
const deadline = /\b(deadline|due by|needs to be ready by|within \d+ days|bago mag|hanggang)\b/i;

const phraseMatch = (haystack: string, needle: string) => haystack.includes(` ${normalizePhrase(needle)} `);
const excluded = (reason: string): Assessment => ({ decision: "excluded", priority: 0, reasons: [reason], reviewFlags: [] });
const review = (code: string): Assessment => ({ decision: "review", priority: 0, reasons: [], reviewFlags: [code] });

export function assessLead(lead: LeadEvidence, filters: LeadFilters, now = new Date()): Assessment {
  if (lead.availability === "closed" || (lead.expires_at && Date.parse(lead.expires_at) <= now.getTime())) {
    return excluded("The request is closed or expired.");
  }
  const content = [lead.title, lead.excerpt].filter(Boolean).join("\n");
  const normalized = ` ${normalizePhrase(content)} `;
  if (promotion.test(content) || employment.test(content)) return excluded("The post advertises services or an employment role.");
  if (lead.contact_instruction === "blocked") return review("contact_restriction");
  const concreteNeed = lead.excerpt?.match(deliverables)?.[0] ?? lead.title.match(deliverables)?.[0];
  if (!concreteNeed || (lead.module === "facebook" && !buyer.test(content))) return review("unclear_website_request");
  if (filters.exclude.some(term => phraseMatch(normalized, term))) return excluded("The request matches an excluded phrase.");
  if (filters.include.length && !filters.include.some(term => phraseMatch(normalized, term))) {
    return excluded("The request falls outside your website preferences.");
  }
  if (!filters.skills.every(skill => mentionsSkill([content, ...lead.skills].join("\n"), skill))) {
    return excluded("The request does not show all required skills.");
  }
  if (filters.max_age_days !== null) {
    const publication = lead.posted_at === null ? NaN : Date.parse(lead.posted_at);
    if (!Number.isFinite(publication) || publication > now.getTime()
        || now.getTime() - publication > filters.max_age_days * 86_400_000) return excluded("The publication age falls outside your filter.");
  }
  const priced = lead.budget_min != null && lead.budget_max != null && lead.budget_currency != null;
  if (filters.budgets.length && (!priced || lead.budget_basis == null || !filters.budgets.some(filter =>
    lead.budget_currency === filter.currency && lead.budget_basis === filter.basis
    && (filter.min == null || decimalUnits(lead.budget_max!) >= decimalUnits(filter.min))
    && (filter.max == null || decimalUnits(lead.budget_min!) <= decimalUnits(filter.max))
  ))) return excluded("The stated currency, billing basis or budget falls outside your filter.");
  const reasons: string[] = [];
  if (priced) reasons.push("The request states a budget.");
  if (lead.expires_at !== null || deadline.test(content)) reasons.push("The request states a deadline.");
  if (details.test(content)) reasons.push("The request names a feature or deliverable.");
  if (lead.contact_instruction && lead.contact_instruction !== "unspecified" && lead.contact_instruction !== "proposal") {
    reasons.push("The requester states how to respond.");
  }
  return { decision: "matched", priority: reasons.length, reasons, reviewFlags: [], deliverable: concreteNeed };
}

export async function draftLead(lead: LeadEvidence, match: Assessment, suggest?: SuggestQuestion) {
  if (match.decision !== "matched" || !match.deliverable || lead.contact_instruction === "blocked") return null;
  const excerpt = lead.excerpt ?? "";
  let question = "Which features should be included in the first version?";
  if (suggest && excerpt) {
    try {
      const candidate = (await suggest({ excerpt, deliverable: match.deliverable }))?.trim();
      if (candidate && candidate.length <= 180 && candidate.endsWith("?") && excerpt.includes(candidate)
          && !/(https?:|@|\b(?:pin|password|credentials)\b)/i.test(candidate)) question = candidate;
    } catch {
      // The evidence-based template is available when local inference fails.
    }
  }
  return `Hi, I saw your request for a ${match.deliverable.toLowerCase()}. ${question}`;
}
