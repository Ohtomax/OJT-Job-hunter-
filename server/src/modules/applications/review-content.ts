import {
  extractDocumentRequirements, hasResolvedLetterInstructions, hasUnsupportedAttachment, invalidHeader, postedRecipient, postedSubject,
  singleLine, unsafeInstruction,
} from "@ojt-job-hunter/domain";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { DraftPatch } from "./review-input.js";
import type { ReviewContext, ReviewSource } from "./review-repository.js";

export const reviewCvRecord = z.object({
  skills: z.array(z.object({ name: z.string() })).default([]),
  projects: z.array(z.object({ title: z.string(), description: z.string() })).default([]),
  experience: z.array(z.object({ title: z.string(), description: z.string() })).default([]),
});
export const reviewStatements = (text: string | null | undefined) => (text ?? "").split(/(?:\r?\n)+|(?<=[.!?])(?=\s+\p{Lu})/u)
  .map(singleLine).filter(Boolean);
const statement = (text: string) => text.replace(/[.!,;:?]+$/u, "").toLowerCase();

function containsInlineLetter(body: string | null, letter: string | null): boolean {
  const lines = new Set(reviewStatements(body));
  return !!letter?.trim() && reviewStatements(letter).every(line => lines.has(line));
}

export const requiresReviewPdf = (source: ReviewSource) => source.application_method === "direct_email"
  && source.cover_letter_required === true && source.instructions.letter_format !== "inline";

function validateSource(context: ReviewContext) {
  const { source } = context;
  if (source.application_method === "external_portal") {
    try {
      const portal = new URL(source.portal_url ?? source.listing_url ?? "");
      if (portal.protocol === "https:" && !portal.username && !portal.password) return;
    } catch { /* The posting has no usable portal. */ }
  } else if (source.application_method === "direct_email") {
    if (z.email().safeParse(postedRecipient(source)).success && !hasUnsupportedAttachment(source)) return;
  }
  throw new HttpError(422, "source_unavailable", "Select a current source with verified application instructions.");
}

export function supportedStatements(context: ReviewContext, texts: (string | null)[]): boolean {
  const parsed = reviewCvRecord.safeParse(context.cv);
  const entries = parsed.success ? [...parsed.data.projects, ...parsed.data.experience] : [];
  const evidence = [
    ...reviewStatements(context.baseline?.body_text), ...reviewStatements(context.baseline?.cover_letter_text),
    ...(parsed.success ? parsed.data.skills.flatMap(({ name }) => [name, `My CV lists ${name}`]) : []),
    ...entries.flatMap(entry => [entry.title, ...reviewStatements(entry.description)]),
    context.full_name ?? "", `I’m applying for the ${context.source.title} role at ${context.source.company}.`,
    `I'm applying for the ${context.source.title} role at ${context.source.company}.`,
  ].map(text => statement(singleLine(text)));
  const allowed = new Set(evidence);
  const nonFactual = /^(?:dear(?: hiring team| recruiter)?|hello(?: hiring team)?|hi|thank you(?: for (?:your time(?: and consideration)?|your consideration|considering my application))?|best(?: regards)?|kind regards|regards|sincerely|please find my cv attached|my cv is attached(?: for your consideration)?)$/u;
  return texts.flatMap(reviewStatements).every(text => !unsafeInstruction.test(text)
    && (allowed.has(statement(text)) || nonFactual.test(statement(text))));
}

export function prepareReviewEdit(context: ReviewContext, change: DraftPatch) {
  validateSource(context);
  const { source, draft } = context;
  const changedSource = draft?.source_id !== source.id || draft.source_snapshot.content_hash !== source.content_hash;
  const direct = source.application_method === "direct_email";
  const flags = ["candidate_authored"];
  const conflicts = source.conflicts ?? [];
  const selected = !!change.selected_source_id || (!changedSource && draft?.source_snapshot.candidate_selected_source === true
    && JSON.stringify(draft.source_snapshot.conflicts) === JSON.stringify(conflicts));
  const expectedSubject = direct ? postedSubject(source, context.full_name) : null;
  const fixed = source.subject_template != null || !!source.instructions.subject_excerpt;
  const subject = direct ? change.subject ?? (changedSource || fixed ? expectedSubject : draft?.subject ?? expectedSubject) : null;
  if (change.subject !== undefined && (!direct || (fixed && change.subject !== expectedSubject))) {
    throw new HttpError(422, "invalid_subject_instructions", "The subject must follow the selected posting’s instructions.");
  }
  if (direct && !subject) flags.push("subject_instruction_unresolved");
  if (direct && !hasResolvedLetterInstructions(source)) flags.push("letter_instruction_unresolved");
  if (direct && !context.rule_current) flags.push("rule_changed");
  if (direct && context.requires_distinct_vacancy) flags.unshift("distinct_vacancy_review");
  if (direct && (!context.full_name || invalidHeader.test(context.full_name))) flags.push("candidate_name_required");
  if (direct && conflicts.length && !selected) flags.push("source_conflict");

  const letter = change.cover_letter === undefined ? (changedSource ? null : draft?.cover_letter_text ?? null) : change.cover_letter;
  const inline = direct && source.cover_letter_required && source.instructions.letter_format === "inline";
  const body = direct ? (change.body ?? (inline && change.cover_letter !== undefined ? letter
    : changedSource ? null : draft?.body_text ?? null)) : null;
  if (direct && !body?.trim()) flags.push("incomplete_packet");
  if ((!direct || source.cover_letter_required) && !letter?.trim()) flags.push("cover_letter_required");
  if (inline && !containsInlineLetter(body, letter)) flags.push("inline_letter_unresolved");
  if (!supportedStatements(context, [body, letter])) flags.push("unsupported_claims");

  const questions = [...new Set((direct ? [] : source.instructions.questions ?? []).map(item => item.question))];
  const answers = new Map(change.answers?.map(item => [item.question, item.answer]));
  if (answers.size !== (change.answers?.length ?? 0) || [...answers.keys()].some(question => !questions.includes(question))) {
    throw new HttpError(422, "invalid_portal_answers", "Answers must correspond to distinct questions on the selected posting.");
  }
  const portalAnswers = questions.map(question => ({ question,
    answer: answers.has(question) ? answers.get(question) ?? null
      : (changedSource ? null : draft?.portal_answers.find(item => item.question === question)?.answer ?? null),
  }));
  if (portalAnswers.some(item => !item.answer)) flags.push("unknown_portal_answers");

  const citations = (draft?.claim_citations ?? []).filter(item => !changedSource
    && [body, letter].some(text => text?.includes(item.claim)));
  const requirements = direct ? (!changedSource && draft?.document_requirements?.length
    ? draft.document_requirements : extractDocumentRequirements(source.description)) : [];
  if (!direct && change.documents?.length) {
    throw new HttpError(422, "invalid_document_selection", "Email attachments require a direct email application.");
  }
  return {
    recipient: direct ? postedRecipient(source) : null, subject, body_text: body, cover_letter_text: letter,
    portal_answers: portalAnswers, claim_citations: citations, review_flags: flags, conflicts, candidate_selected_source: selected,
    document_requirements: requirements, documents: change.documents ?? (changedSource ? [] : null),
  };
}

export function verifyApprovalContent(context: ReviewContext): void {
  validateSource(context);
  const { source, draft } = context;
  const recorded = draft?.document_requirements ?? [];
  if (extractDocumentRequirements(source.description).some(requirement => !recorded.some(item => item.id === requirement.id))
    || draft?.review_flags.includes("required_documents_missing")) {
    throw new HttpError(422, "required_documents_missing", "Select a ready file for each required OJT document and save the draft.");
  }
  const subject = postedSubject(source, context.full_name);
  const fixed = source.subject_template != null || !!source.instructions.subject_excerpt;
  if (!draft || draft.source_snapshot.content_hash !== source.content_hash || !context.rule_current || !context.cv
    || !draft.subject || invalidHeader.test(draft.subject) || (fixed && subject !== draft.subject)
    || !draft.body_text?.trim() || draft.recipient !== postedRecipient(source) || !hasResolvedLetterInstructions(source)
    || (source.cover_letter_required && !draft.cover_letter_text?.trim())
    || (source.cover_letter_required && source.instructions.letter_format === "inline"
      && !containsInlineLetter(draft.body_text, draft.cover_letter_text))
    || draft.review_flags.some(flag => flag !== "candidate_authored" && flag !== "distinct_vacancy_review")) {
    throw new HttpError(422, "review_unresolved", "Review the current source and resolve the draft’s outstanding requirements before approving.");
  }
  if (requiresReviewPdf(source) && !draft.letter_size) {
    throw new HttpError(422, "invalid_application_files", "The required cover-letter PDF is unavailable.");
  }
}
