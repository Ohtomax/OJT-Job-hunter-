export const documentCategories = [
  "application_form", "letter_of_intent", "endorsement_letter", "ojt_acceptance", "training_agreement",
  "work_extension_waiver", "dtr", "weekly_journal", "evaluation_form", "ojt_log_sheet",
] as const;

export const documentPurposes = ["template", "submission"] as const;
export const documentStatuses = ["uploaded", "checking", "ready", "failed"] as const;

export const applicationFileLimits = {
  supplementaryCount: 10,
  decodedBytes: 15 * 1024 * 1024,
  mimeBytes: 22 * 1024 * 1024,
  gmailRequestBytes: 30 * 1024 * 1024,
} as const;

export type DocumentCategory = typeof documentCategories[number];
export type DocumentRequirement = { id: string; category: DocumentCategory | null; label: string; source_quote: string };

const forms: [DocumentCategory, string, RegExp][] = [
  ["application_form", "Application Form", /\b(?:application forms?|form\s*0?1)\b/i],
  ["letter_of_intent", "Letter of Intent", /\b(?:letters? of intent|form\s*0?2)\b/i],
  ["endorsement_letter", "Endorsement Letter", /\b(?:endorsement letters?|letters? of endorsement|form\s*0?3)\b/i],
  ["ojt_acceptance", "OJT Acceptance Form", /\b(?:ojt acceptance forms?|form\s*0?4)\b/i],
  ["training_agreement", "Practicum Training Agreement", /\b(?:training agreements?|form\s*0?5)\b/i],
  ["work_extension_waiver", "Work Extension Waiver", /\b(?:work extension waivers?|form\s*0?6)\b/i],
  ["dtr", "Daily Time Record", /\b(?:dtr|daily time records?|form\s*0?7)\b/i],
  ["weekly_journal", "Weekly Journal", /\b(?:weekly journals?|form\s*0?8)\b/i],
  ["evaluation_form", "Evaluation Form", /\b(?:evaluation forms?|form\s*0?9)\b/i],
  ["ojt_log_sheet", "OJT Log Sheet", /\b(?:ojt log sheets?|form\s*10)\b/i],
];

const attachmentAction = /\b(?:attach|include|submit|provide|upload|send|e-?mail|required|mandatory)\b/i;
const attachmentNoun = /\b(?:forms?|documents?|attachments?|letters?|waivers?|agreements?|proof\s+of)\b/i;
const documentHeading = /^(?:required (?:application )?(?:documents?|forms?|attachments?)|documents? to submit|attachments? required)\s*:/i;
const negated = /\b(?:do not|don't|never|need not|not required|optional|after (?:acceptance|hiring))\b/i;
const excluded = /\b(?:transcripts?|recommendation letters?|passports?|identity cards?|certificates?|passwords?|sign.in codes?|otp|private keys?|bank account details)\b/i;
const standard = /\b(?:cover letter|cover letters|curriculum vitae|cv|résumé|resume)\b/gi;

export function extractDocumentRequirements(description: string, recorded: readonly DocumentRequirement[] = []): DocumentRequirement[] {
  const requirements = [...recorded];
  const ids = new Set(recorded.map(item => item.id));
  const seen = new Set(recorded.map(item => item.category ?? item.source_quote));
  let unclassified = 0;
  let underHeading = false;
  for (const rawLine of description.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const bullet = /^(?:[-•*]|\d+[.)])\s/u.test(line);
    const heading = documentHeading.test(line);
    const listed: boolean = underHeading && (bullet || attachmentNoun.test(line) || forms.some(([, , pattern]) => pattern.test(line)));
    underHeading = heading || listed;
    for (const part of line.split(/(?<=[.!?;])\s+/)) {
      if (requirements.length >= 30) return requirements;
      if (negated.test(part) || excluded.test(part) || !(heading || listed || attachmentAction.test(part))) continue;
      const quote = part.trim().slice(0, 1_000);
      if (heading && /:\s*$/.test(quote)) continue;
      const matches = forms.filter(([, , pattern]) => pattern.test(quote));
      for (const [category, label] of matches) {
        if (requirements.length >= 30) return requirements;
        if (seen.has(category)) continue;
        seen.add(category);
        requirements.push({ id: category, category, label, source_quote: quote });
      }
      const items = matches.length ? quote.split(/\s*(?:,|\b(?:and|as well as|plus)\b)\s*/i) : [quote];
      for (const item of items) {
        if (requirements.length >= 30) return requirements;
        if (!attachmentNoun.test(item.replace(standard, "")) || seen.has(item)
          || forms.some(([, , pattern]) => pattern.test(item))) continue;
        while (ids.has(`unclassified-${unclassified}`)) unclassified += 1;
        const id = `unclassified-${unclassified++}`;
        ids.add(id);
        seen.add(item);
        requirements.push({ id, category: null, label: "Review document requirement", source_quote: item });
      }
    }
  }
  return requirements;
}
