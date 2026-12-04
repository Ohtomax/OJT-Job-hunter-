import { mentionsSkill } from "@ojt-job-hunter/domain";
import { z } from "zod";

const optionalText = z.string().nullish();
const source = z.object({
  title: z.string(), company: z.string(), description: z.string(),
  application_method: z.enum(["direct_email", "external_portal"]).nullable(),
  recruiter_email: optionalText, subject_template: optionalText, cover_letter_required: z.boolean().nullish(),
  instructions: z.object({
    recipient_excerpt: optionalText, subject_excerpt: optionalText, letter_excerpt: optionalText,
    reference_number: optionalText, letter_format: z.enum(["pdf", "inline"]).nullish(),
    questions: z.array(z.object({ question: z.string().max(1_000), excerpt: z.string().max(2_000) })).max(50).default([]),
  }),
});
const cvEntry = z.object({ title: z.string(), description: z.string(), reference: z.string() });
const cv = z.object({
  skills: z.array(z.object({ name: z.string(), reference: z.string() })).default([]),
  projects: z.array(cvEntry).default([]), experience: z.array(cvEntry).default([]),
});
export const packetInput = z.object({
  full_name: z.string().nullable(), source,
  cv, requires_pdf: z.boolean(),
  match: z.object({ distinct_requirements: z.array(z.object({ name: z.string(), excerpt: z.string() })) }),
});

type PacketInput = z.infer<typeof packetInput>;
type Evidence = { id: string; kind: "skill" | "project" | "experience"; title: string; text: string; reference: string };
type Requirement = { id: string; name: string; excerpt: string };

export interface TailoringPrompt {
  role: string;
  company: string;
  requirements: Requirement[];
  cv_evidence: Evidence[];
  portal_questions: { id: string; question: string }[];
}

const selection = z.strictObject({
  model_version: z.string().regex(/^[a-zA-Z0-9._:/-]{1,120}$/),
  mappings: z.array(z.strictObject({ requirement_id: z.string(), evidence_id: z.string() })).max(3),
  answers: z.array(z.strictObject({ question_id: z.string(), evidence_id: z.string(), quote: z.string().max(4_000) })).max(50),
});

const oneLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
const headerControl = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const unsafeInstruction = /\b(?:send|include|provide|enter|upload)\b[^.\n]{0,80}\b(?:passwords?|sign.in codes?|otp|private keys?|bank account details)\b/i;
const unrelatedAttachment = /\b(?:attach|include|send|submit|upload)\b[^.\n]{0,100}\b(?:transcripts?|endorsement letters?|recommendation letters?|passports?|identity cards?|certificates?)\b/i;
const negatedInstruction = /\b(?:never|do not|don't)\s+(?:send|e-?mail|apply|submit|use|attach|provide)\b/i;

function subjectFor(input: PacketInput, flags: Set<string>): string | null {
  const { source: posting, full_name: name } = input;
  const template = posting.subject_template;
  if (template == null) {
    if (posting.instructions.subject_excerpt) {
      flags.add("subject_instruction_unresolved");
      return null;
    }
    const proposed = `${oneLine(posting.title).slice(0, 66)} application – ${oneLine(name ?? "")}`;
    return name && proposed.length <= 200 ? proposed : null;
  }
  const excerpt = posting.instructions.subject_excerpt;
  if (!excerpt?.includes(template) || unsafeInstruction.test(excerpt) || negatedInstruction.test(excerpt)) {
    flags.add("subject_instruction_unresolved");
    return null;
  }
  let unresolved = false;
  const reference = posting.instructions.reference_number;
  const replaced = template.replace(/\[([^\[\]]+)\]|\{([^{}]+)\}/g, (_match, square, curly) => {
    const placeholder = String(square ?? curly).toLowerCase().replace(/[_-]/g, " ").trim();
    const values: Record<string, string | null | undefined> = {
      "full name": name, "job title": posting.title,
      "reference number": reference && posting.description.includes(reference) ? reference : null,
    };
    const value = Object.hasOwn(values, placeholder) ? values[placeholder] : null;
    if (!value) unresolved = true;
    return value ?? "";
  });
  if (unresolved || /[\[\]{}]/.test(replaced) || headerControl.test(replaced) || !replaced.trim() || replaced.length > 200) {
    flags.add("subject_instruction_unresolved");
    return null;
  }
  return replaced;
}

function recipientFor(input: PacketInput, flags: Set<string>): string | null {
  const { recruiter_email: email, instructions } = input.source;
  const excerpt = instructions.recipient_excerpt ?? "";
  const addresses = excerpt.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  const stated = new Set(addresses.map(address => address.toLowerCase()));
  if (!email || !z.email().safeParse(email).success || stated.size !== 1 || !stated.has(email.toLowerCase())
    || !/\b(?:e-?mail|send|apply|submit)\b/i.test(excerpt.replace(addresses[0] ?? "", ""))
    || negatedInstruction.test(excerpt) || unsafeInstruction.test(excerpt)) {
    flags.add("recipient_instruction_unresolved");
    return null;
  }
  return email;
}

function safeEvidence(text: string): boolean {
  return text.length > 0 && text.length <= 500 && !unsafeInstruction.test(text) && !negatedInstruction.test(text);
}

function supports(item: Evidence, requirement: Requirement): boolean {
  return mentionsSkill(item.text, requirement.name);
}

export function prepareTailoring(input: PacketInput): TailoringPrompt {
  const { source: posting, match } = input;
  const requirements = match.distinct_requirements.slice(0, 100).flatMap(({ name, excerpt }, index) =>
    name && name.length <= 120 && excerpt && excerpt.length <= 2_000 && posting.description.includes(excerpt)
      && mentionsSkill(excerpt, name) && !unsafeInstruction.test(excerpt) && !negatedInstruction.test(excerpt)
      ? [{ id: `requirement-${index}`, name: oneLine(name), excerpt }] : []);
  const evidence: Evidence[] = [];
  for (const [kind, entries] of [["project", input.cv.projects], ["experience", input.cv.experience]] as const) {
    for (const entry of entries) {
      const title = oneLine(entry.title);
      const text = oneLine(entry.description);
      if (entry.reference && safeEvidence(title) && safeEvidence(text)) {
        evidence.push({ id: `cv-${evidence.length}`, kind, title, text, reference: entry.reference });
      }
    }
  }
  for (const skill of input.cv.skills) {
    const text = oneLine(skill.name);
    if (skill.reference && safeEvidence(text)) {
      evidence.push({ id: `cv-${evidence.length}`, kind: "skill", title: text, text, reference: skill.reference });
    }
  }
  const portalQuestions = posting.application_method === "external_portal" ? posting.instructions.questions : [];
  return {
    role: oneLine(posting.title), company: oneLine(posting.company), requirements,
    cv_evidence: evidence.filter(item => requirements.some(requirement => supports(item, requirement))
      || (portalQuestions.some(({ question }) => /\bportfolio\b/i.test(question)) && /\bportfolio\s*:/i.test(item.text)))
      .slice(0, 60),
    portal_questions: portalQuestions.map(({ question }, index) => ({ id: `question-${index}`, question })),
  };
}

export function fixtureTailoring(prompt: TailoringPrompt): Promise<unknown> {
  const mappings = prompt.requirements.flatMap(requirement => {
    const candidate = prompt.cv_evidence.find(item => supports(item, requirement));
    return candidate ? [{ requirement_id: requirement.id, evidence_id: candidate.id }] : [];
  }).slice(0, 3);
  return Promise.resolve({ model_version: "fixture-v1", mappings, answers: [] });
}

function portalAnswer(question: string, text: string, quote: string): string | null {
  if (!/\bportfolio\b.*\b(?:link|url)\b|\b(?:link|url)\b.*\bportfolio\b/i.test(question)) return null;
  const stated = /\bportfolio\s*:\s*(https:\/\/[^\s<>]+?)\s*(?:$|\s)/i.exec(text)?.[1];
  if (!stated || stated !== quote) return null;
  try {
    const url = new URL(stated);
    return url.protocol === "https:" && !url.username && !url.password ? stated : null;
  } catch { return null; }
}

export function buildPacket(input: PacketInput, prompt: TailoringPrompt, output: unknown) {
  const flags = new Set<string>();
  const direct = input.source.application_method === "direct_email";
  const portal = input.source.application_method === "external_portal";
  const inferred = selection.safeParse(output);
  if (!inferred.success) flags.add("unsupported_claims");
  if (!input.full_name || headerControl.test(input.full_name)) flags.add("candidate_name_required");
  const { recipient_excerpt: recipientExcerpt, subject_excerpt: subjectExcerpt, letter_excerpt: letterExcerpt } = input.source.instructions;
  if (direct && [recipientExcerpt, subjectExcerpt, letterExcerpt].some(excerpt => excerpt && unrelatedAttachment.test(excerpt))) {
    flags.add("unsupported_attachment_instruction");
  }
  if (direct && (input.source.cover_letter_required == null
    || (input.source.cover_letter_required && (!input.source.instructions.letter_excerpt
      || !/\bcover\s+letter\b/i.test(input.source.instructions.letter_excerpt)
      || unsafeInstruction.test(input.source.instructions.letter_excerpt)
      || negatedInstruction.test(input.source.instructions.letter_excerpt))))) flags.add("letter_instruction_unresolved");

  const citations: { claim: string; cv_reference: string; posting_excerpt: string }[] = [];
  const paragraphs: string[] = [];
  const used = new Set<string>();
  for (const mapping of inferred.success ? inferred.data.mappings : []) {
    const requirement = prompt.requirements.find(item => item.id === mapping.requirement_id);
    const item = prompt.cv_evidence.find(evidence => evidence.id === mapping.evidence_id);
    if (!requirement || !item || !supports(item, requirement)) {
      flags.add("unsupported_claims");
      continue;
    }
    if (used.has(requirement.id)) continue;
    used.add(requirement.id);
    const claim = item.kind === "skill" ? `My CV lists ${item.text}.`
      : `${item.title} (${item.kind}): ${item.text}`;
    citations.push({ claim, cv_reference: item.reference, posting_excerpt: requirement.excerpt });
    paragraphs.push(`Your posting calls for ${requirement.name}. ${claim}`);
  }
  if (citations.length === 0) flags.add("missing_cv_evidence");

  const answers = prompt.portal_questions.map(({ id, question }) => {
    const proposed = inferred.success ? inferred.data.answers.find(answer => answer.question_id === id) : undefined;
    const item = prompt.cv_evidence.find(evidence => evidence.id === proposed?.evidence_id);
    const answer = proposed && item ? portalAnswer(question, item.text, proposed.quote) : null;
    if (!answer) flags.add("unknown_portal_answers");
    else if (item) {
      const excerpt = input.source.instructions.questions.find(entry => entry.question === question)?.excerpt;
      if (excerpt) citations.push({ claim: answer, cv_reference: item.reference, posting_excerpt: excerpt });
    }
    return { question, answer };
  });

  const subject = direct ? subjectFor(input, flags) : null;
  if (direct && !subject) flags.add("subject_instruction_unresolved");
  const recipient = direct ? recipientFor(input, flags) : null;
  const name = input.full_name ? oneLine(input.full_name) : "";
  const introduction = `I’m applying for the ${prompt.role} role at ${prompt.company}.`;
  const closing = name ? `Best regards,\n${name}` : "Thank you for considering my application.";
  const letter = (portal || input.source.cover_letter_required) && paragraphs.length
    ? ["Dear hiring team,", introduction, ...paragraphs, closing].join("\n\n") : null;
  const bodyParagraphs = input.source.instructions.letter_format === "inline" ? paragraphs : paragraphs.slice(0, 1);
  const body = direct ? ["Dear hiring team,", introduction, ...bodyParagraphs,
    "My CV is attached for your consideration.", closing].join("\n\n") : null;
  return {
    recipient, subject, body_text: body, cover_letter_text: letter, portal_answers: answers, claim_citations: citations,
    review_flags: [...flags], model_version: inferred.success ? inferred.data.model_version : null,
  };
}
