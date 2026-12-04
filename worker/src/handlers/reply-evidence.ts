import { createHash } from "node:crypto";
import { normalizePhrase } from "@ojt-job-hunter/domain";
import { z } from "zod";

const outcome = z.enum(["interview_invite", "assessment", "rejected", "replied"]);
const proposal = z.strictObject({
  model_version: z.string().regex(/^[a-zA-Z0-9._:/-]{1,120}$/),
  decision: z.strictObject({ outcome, quote: z.string().trim().min(3).max(1_500) }).nullable(),
  actions: z.array(z.strictObject({ kind: z.enum(["document", "next_step"]), label: z.string().trim().min(3).max(160),
    quote: z.string().trim().min(3).max(1_500), due_text: z.string().trim().min(2).max(120).nullable() })).max(20),
});
type Outcome = z.infer<typeof outcome>;
export type ReplyPrompt = { current_reply: string };

export const replyParserVersion = "grounded-reply-v1";
const ask = /\b(?:please|kindly|must|required|request|need|provide|send|submit|upload|confirm|share|complete|reply|bring|return|fill|attend|take)\b/i;
const denied = /\b(?:do not|don't|never|no need|not required|not necessary|no longer need)\b/i;
const requests = [
  { label: /\b(?:TOR|transcript(?: of records)?|endorsement letter|résumé|resume|CV|cover letter|certificate|portfolio link)\b/iu, kind: "document" },
  { label: /\b(?:confirm your availability|book a time|complete the (?:(?:coding|technical|skills) )?assessment|submit the coding test|reply with your availability)\b/iu, kind: "next_step" },
] as const;

export function prepareReply(body: string): ReplyPrompt {
  const current: string[] = [];
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    if (/^\s*(?:On .{5,400} wrote:|[- ]{2,}(?:Original Message|Forwarded message)[- ]{2,}|From:\s*[^\n]+<[^>]+>)/i.test(line)) break;
    if (!/^\s*>/.test(line)) current.push(line);
  }
  return { current_reply: current.join("\n").slice(0, 20_000).trim() };
}

function verdict(text: string): Outcome | null {
  if (/\b(?:not (?:be )?(?:selected|shortlisted|proceeding|moving forward)|(?:move|moving) forward with (?:other|another)|we (?:must )?decline|unsuccessful|cannot offer)\b/i.test(text)) return "rejected";
  if (/\b(?:assessment|coding (?:test|challenge)|technical test|skills test)\b/i.test(text)
    && !denied.test(text) && /\b(?:invite|complete|take|submit|assessment link|assessment deadline|scheduled)\b/i.test(text)) return "assessment";
  if (/\binterview\b/i.test(text) && !denied.test(text)
    && /\b(?:invite|schedule|scheduled|availability|attend|join|interview on|interview at)\b/i.test(text)) return "interview_invite";
  if (/\b(?:received|reviewing|thank you|thanks|application|please|kindly)\b/i.test(text)) return "replied";
  return null;
}

const datePart = /\b(?:by|before|due(?:\s+on)?|deadline(?:\s+is)?)\s+([^.!?\n;]{2,100})/i;
const months = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];

function dateOnly(value: string): string | null {
  const standard = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  const spelled = /^(\p{L}+)\s+(\d{1,2}),?\s+(\d{4})$/iu.exec(value);
  const year = Number(standard?.[1] ?? spelled?.[3]);
  const month = standard ? Number(standard[2]) : months.indexOf((spelled?.[1] ?? "").toLowerCase()) + 1;
  const day = Number(standard?.[3] ?? spelled?.[2]);
  if (!standard && !spelled || year < 1900 || year > 9999 || month < 1 || month > 12 || day < 1) return null;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 ? date.toISOString().slice(0, 10) : null;
}

function dueDate(quote: string, raw: string | null) {
  const stated = datePart.exec(quote)?.[1]?.trim();
  if (!raw || !stated || !quote.includes(raw) || !stated.startsWith(raw)
    || (stated.length > raw.length && /[\p{L}\p{N}:]/u.test(stated[raw.length]))) {
    return { due_text: null, local_date: null, exact_due: null };
  }
  const iso = z.iso.datetime({ offset: true }).safeParse(raw);
  return { due_text: raw, local_date: stated === raw ? dateOnly(raw) : null, exact_due: iso.success ? raw : null };
}

export function fixtureReply(prompt: ReplyPrompt): Promise<unknown> {
  const lines = prompt.current_reply.split("\n").map(line => line.trim()).filter(Boolean);
  const decisions = lines.flatMap(quote => {
    const result = verdict(quote);
    return result ? [{ outcome: result, quote }] : [];
  });
  const decision = decisions.find(item => item.outcome !== "replied") ?? decisions[0] ?? null;
  const actions = lines.filter(line => ask.test(line) && !denied.test(line)).flatMap(quote => requests.flatMap(item =>
    [...quote.matchAll(new RegExp(item.label.source, "giu"))].map(match => ({ kind: item.kind, label: match[0], quote,
      due_text: datePart.exec(quote)?.[1]?.trim() ?? null }))));
  return Promise.resolve({ model_version: "fixture-reply-v1", decision, actions: actions.slice(0, 20) });
}

function sourceFor(text: string, quote: string): string | null {
  const index = text.indexOf(quote);
  if (index < 0) return null;
  const start = text.lastIndexOf("\n", index - 1) + 1;
  const end = text.indexOf("\n", index + quote.length);
  return text.slice(start, end < 0 ? undefined : end);
}

export function validateReply(prompt: ReplyPrompt, response: unknown) {
  const parsed = proposal.safeParse(response);
  if (!parsed.success) return { state: "needs_review", model_version: null, classification: null, quote: null,
    actions: [], issues: ["invalid_inference"] } as const;
  const { current_reply: text } = prompt;
  const { decision, actions, model_version } = parsed.data;
  const issues = new Set<string>();
  const decisionSource = decision && sourceFor(text, decision.quote);
  const observedVerdict = decisionSource && verdict(decisionSource);
  const accepted = decision && observedVerdict === decision.outcome && verdict(decision.quote) === decision.outcome ? decision : null;
  if (decision && !accepted) issues.add("unverified_decision");

  const verified = new Map<string, { item_key: string; kind: "document" | "next_step"; label: string; evidence_quote: string;
    due_text: string | null; local_date: string | null; exact_due: string | null }>();
  for (const item of actions) {
    const source = sourceFor(text, item.quote);
    if (!source || !ask.test(item.quote) || denied.test(source) || !item.quote.includes(item.label)
      || !/\p{L}/u.test(item.label) || /[\r\n\p{Cc}]/u.test(item.label)) {
      issues.add("unverified_action");
      continue;
    }
    const key = createHash("sha256").update(`${item.kind}:${normalizePhrase(item.label)}`).digest("hex");
    if (!verified.has(key)) verified.set(key, { item_key: key, kind: item.kind, label: item.label,
      evidence_quote: item.quote, ...dueDate(item.quote, item.due_text) });
  }
  return { state: issues.size || (!accepted && !verified.size) ? "needs_review" : "complete", model_version,
    classification: accepted?.outcome ?? null, quote: accepted?.quote ?? null, actions: [...verified.values()], issues: [...issues] };
}
