import { caseFold } from "unicode-case-folding";
import { containsPhrase, normalizePhrase } from "./normalization.js";

export interface MatchRule {
  id: string;
  version: string;
  name: string;
  enabled: boolean;
  mode: "approval_queue" | "auto_send";
  target_titles: string[];
  required_keywords: string[];
  excluded_keywords: string[];
  locations: string[];
  work_modes: string[];
  min_match_score: number;
  daily_email_cap: number;
  created_at: string;
}

export interface MatchSource {
  id: string;
  version: string;
  title: string;
  company: string;
  platform: string;
  listing_url: string | null;
  description: string;
  location: string | null;
  work_mode: string | null;
  application_method: "direct_email" | "external_portal" | null;
  recruiter_email: string | null;
  portal_url: string | null;
  subject_template: string | null;
  cover_letter_required: boolean | null;
  instructions: Record<string, unknown>;
  content_hash: string;
  is_current: boolean;
  availability: "open" | "closed" | "unknown";
  expires_at: Date | null;
  last_seen_at: string;
}

export interface CvEvidence {
  skills: { name: string; reference: string }[];
  projects: { title: string; description: string; reference: string }[];
  experience: { title: string; description: string; reference: string }[];
}

interface Requirement {
  name: string;
  excerpt: string;
  identifier: string;
}

export const qualificationVersion = "explicit-skill-coverage-v1";
const normalizationVersion = "nfkc-casefold-whole-phrase-v1";
const extractionVersion = "cited-requirements-v2";

function normalizeSkill(value: string): string {
  return caseFold(value.normalize("NFKC")).replace(/[^\p{L}\p{M}\p{N}+#.]+/gu, " ")
    .split(/\s+/).map(token => token.replace(/\.+$/, "")).filter(Boolean).join(" ");
}

export function mentionsSkill(text: string, skill: string): boolean {
  return containsPhrase(normalizeSkill(text), normalizeSkill(skill));
}

const skillsHeading = /^(?:required (?:(?:technical|tech) )?(?:skills?|technologies|tools)|must[- ]have skills|technical skills required)(?:\s*:\s*(.*))?$/i;
const qualificationsHeading = /^(?:(?:(?:minimum|basic|required|ideal candidate|job) )?(?:requirements|qualifications)|required|what you['’]ll need)(?:(?:\s*:\s*| include\s+)(.*))?$/i;
const optionalOrAmbiguous = /\b(?:no|not|optional|preferred|preferably|desirable|bonus|nice[- ]to[- ]have|a (?:strong )?plus|or|such as|for example|at least one)\b|e\.g\.|\s\/\s/i;
const skillPrefix = /^(?:(?:strong|solid|working|hands-on|proven) )?(?:proficiency in|proficient (?:in|with)|experience (?:in|with)|knowledge of|familiarity with)\s+(.+)$/i;
const shortSkill = /^[\p{L}\p{N}.+#-]+(?: [\p{Lu}\d.][\p{L}\p{N}.+#-]*){0,3}$/u;

function skillList(value: string, broadSection = false): string[] {
  // Keep the original line for evidence. A following sentence can contain unrelated instructions.
  const clause = value.split(/\.\s+/, 1)[0].replace(/\.$/, "").trim();
  if (!clause || optionalOrAmbiguous.test(clause)) return [];
  const statement = skillPrefix.exec(clause)?.[1];
  const names = (statement ?? clause).split(/[,;|]\s*(?:and\s+)?|\s+and\s+/i).map(part => part.trim()).filter(Boolean);
  // Broad qualifications sections also contain duties. Only accept concise lists or explicit skill statements.
  if (names.some(name => name.split(" ").length > 6 || (broadSection && !statement && !shortSkill.test(name)))) return [];
  return names;
}

function requirementsFrom(source: MatchSource): Requirement[] {
  const requirements = new Map<string, Requirement>();
  function add(name: string, excerpt: string) {
    const trimmed = name.trim();
    const identifier = normalizeSkill(trimmed);
    if (identifier && trimmed.length <= 120 && !requirements.has(identifier)
      && containsPhrase(normalizeSkill(excerpt), identifier)) {
      requirements.set(identifier, { name: trimmed, excerpt, identifier });
    }
  }

  const declared = source.instructions.requirements;
  if (Array.isArray(declared)) {
    for (const entry of declared) {
      if (!entry || typeof entry !== "object" || typeof entry.skill !== "string" || typeof entry.excerpt !== "string") continue;
      if (entry.excerpt.trim() && source.description.includes(entry.excerpt)) add(entry.skill, entry.excerpt);
    }
  }
  let section: "skills" | "qualifications" | undefined;
  for (const raw of source.description.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.length > 2_000) {
      section = undefined;
      continue;
    }
    const bullet = /^(?:[-*•]|\d+[.)])\s+(.+)$/.exec(line);
    const text = (bullet?.[1] ?? line).replace(/\s+/g, " ");
    const skills = skillsHeading.exec(text);
    const qualifications = qualificationsHeading.exec(text);
    if (skills || qualifications) {
      section = skills ? "skills" : "qualifications";
      const inline = skills?.[1] ?? qualifications?.[1] ?? "";
      for (const name of skillList(inline, section === "qualifications")) add(name, line);
      continue;
    }
    // Nested category labels in formatted job boards are not standalone skill requirements.
    if (section && bullet && /^(?:education|experience|technical skills|programming languages):/i.test(text)) continue;
    if (/^(?:preferred|nice[- ]to[- ]have|bonus|responsibilities|about|benefits|education|optional|duties)\b/i.test(text)
      || text.endsWith(":")) {
      section = undefined;
      continue;
    }
    const mandatory = /^(?:proficiency in (.+?) is (?:required|mandatory)|you must be proficient in (.+?))\.?$/i.exec(text);
    const statement = mandatory?.[1] ?? mandatory?.[2];
    if (statement) {
      for (const name of skillList(statement)) add(name, line);
    } else if (section && (bullet || skillPrefix.test(text))) {
      for (const name of skillList(text, section === "qualifications")) add(name, line);
    } else section = undefined;
  }
  return [...requirements.values()];
}

export function coverage(source: MatchSource, cv: CvEvidence) {
  const requirements = requirementsFrom(source);
  const evidence = [
    ...cv.skills.map(skill => ({ phrase: normalizeSkill(skill.name), reference: skill.reference, kind: "skill" })),
    ...cv.projects.map(entry => ({ phrase: normalizeSkill(`${entry.title} ${entry.description}`), reference: entry.reference, kind: "project" })),
    ...cv.experience.map(entry => ({ phrase: normalizeSkill(`${entry.title} ${entry.description}`), reference: entry.reference, kind: "experience" })),
  ];
  const evaluated = requirements.map(requirement => {
    const cvMatch = evidence.find(item => item.reference && containsPhrase(item.phrase, requirement.identifier));
    return { ...requirement, cv_reference: cvMatch?.reference ?? null, cv_kind: cvMatch?.kind ?? null };
  });
  const covered = evaluated.filter(requirement => requirement.cv_reference !== null).length;
  return {
    score: evaluated.length ? Math.floor(100 * covered / evaluated.length) : 0,
    evidence: {
      extraction_version: extractionVersion, normalizer_version: normalizationVersion, scorer_version: qualificationVersion,
      distinct_requirements: evaluated,
      covered, missing: evaluated.length - covered, empty_requirement_set: evaluated.length === 0,
    },
  };
}

function gates(rule: MatchRule, source: MatchSource) {
  const title = normalizePhrase(source.title);
  const body = normalizePhrase(source.description);
  const hasTerm = (phrase: string) => {
    const term = normalizePhrase(phrase);
    return containsPhrase(title, term) || containsPhrase(body, term);
  };
  return {
    title: rule.target_titles.some(phrase => containsPhrase(title, normalizePhrase(phrase))),
    required_keywords: rule.required_keywords.every(hasTerm),
    excluded_keywords: !rule.excluded_keywords.some(hasTerm),
    location: rule.locations.length === 0 || (source.location !== null
      && rule.locations.some(location => normalizePhrase(location) === normalizePhrase(source.location ?? ""))),
    work_mode: rule.work_modes.length === 0 || (source.work_mode !== null && rule.work_modes.includes(source.work_mode)),
  };
}

type Qualification = {
  rule: MatchRule; source: MatchSource; score: number;
  evidence: ReturnType<typeof coverage>["evidence"] & { hard_checks: ReturnType<typeof gates> };
};

function method(source: MatchSource): number {
  return source.application_method === "direct_email" ? 2 : source.application_method === "external_portal" ? 1 : 0;
}

function preferred(candidate: Qualification, best: Qualification): boolean {
  if (candidate.score !== best.score) return candidate.score > best.score;
  if (candidate.rule.created_at !== best.rule.created_at) return candidate.rule.created_at < best.rule.created_at;
  if (candidate.rule.id !== best.rule.id) return candidate.rule.id < best.rule.id;
  if (method(candidate.source) !== method(best.source)) return method(candidate.source) > method(best.source);
  if (candidate.source.last_seen_at !== best.source.last_seen_at) return candidate.source.last_seen_at > best.source.last_seen_at;
  return candidate.source.id < best.source.id;
}

export function qualifyOpportunity(rules: MatchRule[], sources: MatchSource[], cv: CvEvidence, now: Date): Qualification | null {
  let best: Qualification | null = null;
  for (const source of sources) {
    if (!source.is_current || source.availability === "closed" || (source.expires_at && source.expires_at <= now)) continue;
    let match: ReturnType<typeof coverage> | undefined;
    for (const rule of rules) {
      if (!rule.enabled) continue;
      const hard = gates(rule, source);
      if (!Object.values(hard).every(Boolean)) continue;
      match ??= coverage(source, cv);
      if (match.score < rule.min_match_score) continue;
      const choice = { rule, source, score: match.score, evidence: { ...match.evidence, hard_checks: hard } };
      if (!best || preferred(choice, best)) best = choice;
    }
  }
  return best;
}
