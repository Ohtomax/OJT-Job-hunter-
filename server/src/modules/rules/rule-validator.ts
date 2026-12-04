import { containsPhrase, normalizePhrase } from "@ojt-job-hunter/domain";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";

const phrase = z.string().trim().min(1).max(120);
const phrases = z.array(phrase).max(50);
const fields = {
  name: z.string().trim().min(1).max(100),
  enabled: z.boolean(), mode: z.enum(["approval_queue", "auto_send"]),
  target_titles: phrases.min(1), required_keywords: phrases, excluded_keywords: phrases, locations: phrases,
  work_modes: z.array(z.enum(["remote", "hybrid", "onsite"])).max(3),
  min_match_score: z.int().min(0).max(100), daily_email_cap: z.int().min(0).max(100),
};
const completeRule = z.strictObject(fields);
const createInput = completeRule.partial().required({ name: true, target_titles: true }).extend({ rule_id: z.uuid() });
const patchInput = completeRule.partial().extend({ expected_version: z.int().positive() })
  .refine(input => Object.keys(input).length > 1);

export type RuleSettings = z.infer<typeof completeRule>;
export type RulePatch = z.infer<typeof patchInput>;

function validationError(fields: Record<string, string[]>) {
  return new HttpError(422, "invalid_rule", "Check the rule fields and try again.", fields);
}

function parse<Value>(schema: z.ZodType<Value>, input: unknown): Value {
  const result = schema.safeParse(input);
  if (result.success) return result.data;
  const hints: Record<string, string[]> = Object.create(null);
  for (const issue of result.error.issues) {
    hints[issue.path.join(".") || "body"] = ["Provide a valid rule value."];
  }
  throw validationError(hints);
}

export function validateRule(settings: RuleSettings): RuleSettings {
  const value = parse(completeRule, settings);
  const errors: Record<string, string[]> = {};
  for (const field of ["target_titles", "required_keywords", "excluded_keywords", "locations", "work_modes"] as const) {
    const phrases = value[field].map(normalizePhrase);
    if (phrases.includes("") || new Set(phrases).size !== phrases.length) {
      errors[field] = ["Use distinct phrases that contain a matchable term."];
    }
  }
  const excluded = value.excluded_keywords.map(normalizePhrase);
  const required = value.required_keywords.map(normalizePhrase);
  if (required.some(phrase => excluded.some(exclusion => containsPhrase(phrase, exclusion)))) {
    errors.excluded_keywords = ["Excluded phrases cannot also be required."];
  }
  if (Object.keys(errors).length) throw validationError(errors);
  return value;
}

export function parseRuleCreate(input: unknown): { id: string; settings: RuleSettings } {
  const { rule_id: id, ...value } = parse(createInput, input);
  const settings = validateRule({
    enabled: true, mode: "approval_queue", required_keywords: [], excluded_keywords: [], locations: [],
    work_modes: [], min_match_score: 70, daily_email_cap: 5, ...value,
  });
  return { id, settings };
}

export function parseRulePatch(input: unknown): RulePatch {
  return parse(patchInput, input);
}
