import { extractDocumentRequirements } from "./documents.js";

export interface PostingInstructions {
  title: string;
  description: string;
  recruiter_email?: string | null;
  subject_template?: string | null;
  cover_letter_required?: boolean | null;
  instructions: {
    recipient_excerpt?: string | null;
    subject_excerpt?: string | null;
    letter_excerpt?: string | null;
    reference_number?: string | null;
    letter_format?: "inline" | "pdf" | null;
  };
}

export const singleLine = (value: string) => value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\s]+/gu, " ").trim();
export const invalidHeader = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
export const unsafeInstruction = /\b(?:send|include|provide|enter|upload)\b[^.\n]{0,80}\b(?:passwords?|sign.in codes?|otp|private keys?|bank account details)\b/i;
export const negatedInstruction = /\b(?:never|do not|don't)\s+(?:send|e-?mail|apply|submit|use|attach|provide)\b/i;
const unrelatedAttachment = /\b(?:attach|include|send|submit|upload)\b[^.\n]{0,100}\b(?:transcripts?|recommendation letters?|passports?|identity cards?|certificates?)\b/i;
const endorsementInstruction = /\b(?:attach|include|send|submit|upload)\b[^.\n]{0,100}\bendorsement letters?\b/i;

export function postedSubject(posting: PostingInstructions, name: string | null): string | null {
  const template = posting.subject_template;
  const excerpt = posting.instructions.subject_excerpt;
  if (template == null) {
    if (excerpt || !name || invalidHeader.test(name)) return null;
    const proposed = `${singleLine(posting.title).slice(0, 66)} application – ${singleLine(name)}`;
    return proposed.length <= 200 ? proposed : null;
  }
  if (!excerpt?.includes(template) || unsafeInstruction.test(excerpt) || negatedInstruction.test(excerpt)) return null;

  let unresolved = false;
  const reference = posting.instructions.reference_number;
  const values: Record<string, string | null> = {
    "full name": name, "job title": posting.title,
    "reference number": reference && posting.description.includes(reference) ? reference : null,
  };
  const replaced = template.replace(/\[([^\[\]]+)\]|\{([^{}]+)\}/g, (_match, square, curly) => {
    const placeholder = String(square ?? curly).toLowerCase().replace(/[_-]/g, " ").trim();
    const value = Object.hasOwn(values, placeholder) ? values[placeholder] : null;
    if (!value) unresolved = true;
    return value ?? "";
  });
  return unresolved || /[\[\]{}]/.test(replaced) || invalidHeader.test(replaced) || !replaced.trim() || replaced.length > 200
    ? null : replaced;
}

export function postedRecipient(posting: PostingInstructions): string | null {
  const email = posting.recruiter_email;
  const excerpt = posting.instructions.recipient_excerpt ?? "";
  const addresses = excerpt.match(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi) ?? [];
  const stated = new Set(addresses.map(address => address.toLowerCase()));
  return email && stated.size === 1 && stated.has(email.toLowerCase())
    && /\b(?:e-?mail|send|apply|submit)\b/i.test(excerpt.replace(addresses[0] ?? "", ""))
    && !negatedInstruction.test(excerpt) && !unsafeInstruction.test(excerpt) ? email : null;
}

export function hasUnsupportedAttachment({ instructions, description }: PostingInstructions): boolean {
  const groundedEndorsement = extractDocumentRequirements(description).some(requirement => requirement.category === "endorsement_letter");
  return [instructions.recipient_excerpt, instructions.subject_excerpt, instructions.letter_excerpt]
    .some(excerpt => !!excerpt && (unrelatedAttachment.test(excerpt) || (!groundedEndorsement && endorsementInstruction.test(excerpt))));
}

export function hasResolvedLetterInstructions(posting: PostingInstructions): boolean {
  if (posting.cover_letter_required === false) return true;
  const statement = posting.instructions.letter_excerpt;
  return posting.cover_letter_required === true && Boolean(statement && /\bcover\s+letter\b/i.test(statement)
    && !unsafeInstruction.test(statement) && !negatedInstruction.test(statement));
}
