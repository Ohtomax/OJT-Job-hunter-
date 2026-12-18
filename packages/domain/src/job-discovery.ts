import { containsPhrase, normalizePhrase } from "./normalization.js";
import { coverage, type CvEvidence, type MatchRule, type MatchSource } from "./qualification.js";

export const discoveryPolicyVersion = "ph-remote-part-time-web-v1";
const web = /\b(?:web(?:site)?|front ?end|back ?end|full ?stack|react(?: ?js)?|next ?js|node ?js|laravel|php|java ?script|type ?script|wordpress|shopify)\b/;
const developer = /\b(?:developers?|engineers?|programmers?)\b/;
const software = /\bsoftware (?:developers?|engineers?|programmers?)\b/;

// The index has no description. Defer broad software titles to the detail check.
export function isDiscoveryJobTitle(title: string, description?: string): boolean {
  const role = normalizePhrase(title);
  if (!developer.test(role) || /\b(?:mobile|android|ios|react native|embedded|firmware|game|desktop)\b/.test(role)
    && !/\b(?:web(?:site)?|front ?end|back ?end|full ?stack)\b/.test(role)) return false;
  return web.test(role) || (software.test(role) && (description === undefined || web.test(normalizePhrase(description))));
}

function normalize(value: string) {
  return normalizePhrase(value).replace(/\b(part|full)time\b/g, "$1 time");
}

const places = /\b(?:philippines|ph|angeles city|pampanga|central luzon|clark(?: freeport zone| global city)?|metro manila|manila|cebu|davao|makati|quezon city|taguig|pasig|iloilo|baguio|laguna|bulacan|cavite|rizal|bacolod|mandaluyong|pasay)\b/;
const preferred = /\b(?:angeles city|pampanga|clark|central luzon)\b/;
const eligibleCountry = /\b(?:remote (?:in|from)|(?:open|available) to|(?:applicants|candidates|developers) (?:in|from)|anywhere in|based in|work(?:ing)? (?:in|from)|reside in|located in|hiring in) (?:the )?(?:philippines|ph|filipino)\b|\b(?:philippines|ph|filipino) (?:based|applicants|residents|candidates|only)\b/;
const country = "(?:usa?|u s(?: a)?|united states|uk|united kingdom|canada|australia|india|singapore|europe|eu|new zealand|japan|germany)";
const restriction = new RegExp("\\b(?:" + country + " (?:residents? |applicants? |candidates? )?only|(?:must (?:be (?:based |located )?in|reside in)|restricted to|only (?:in|for)) (?:the )?" + country + ")\\b");
const excludedCountry = /\b(?:except|excluding|not (?:available|open) (?:in|to)|no|outside) (?:(?:applicants|candidates|residents) (?:of|in|from) )?(?:the )?(?:philippines|ph|filipino)\b|\b(?:philippines|ph|filipino) (?:applicants |candidates )?(?:are )?not (?:eligible|accepted|allowed)\b/;
const options = /\b(?:part time (?:and|or) full time|full time (?:and|or) part time|part time (?:roles? |work )?(?:also )?(?:available|accepted|welcome|option|offered))\b/;
const forbidden = /\b(?:unpaid|uncompensated|volunteer(?:ing)?|without pay|no pay|interns?|internships?|ojt|on the job training)\b/;
const negated = /\b(?:full time only|(?:no|not|excluding|cannot (?:offer|accept)|do not (?:offer|accept)) (?:a )?part time|part time (?:work |applicants? |roles? )?(?:is |are )?not (?:available|accepted|permitted|offered))\b/;
const incompatibleMode = /\b(?:hybrid|on ?site|not (?:a )?remote|no remote|remote (?:is )?not (?:available|allowed))\b/;

export type DiscoveryStatus = "qualified" | "incomplete" | "excluded" | "expired" | "below_threshold" | "provisional";

// Automatic email needs an unambiguous schedule even when discovery permits mixed options.
export function allowsPartTimeApplication(posting: { title: string; description: string; location: string | null }) {
  const text = normalize(posting.title + " " + posting.description);
  const place = normalize(posting.location ?? "");
  const scope = text + " " + place;
  return isDiscoveryJobTitle(posting.title,posting.description) && /\b(?:philippines|ph)\b/.test(place)
    && containsPhrase(text,"part time") && !containsPhrase(text,"full time")
    && !negated.test(text) && !forbidden.test(text) && !restriction.test(scope) && !excludedCountry.test(scope);
}

export function evaluateDiscoveryJob(rules: MatchRule[], source: MatchSource, cv: CvEvidence | null, now: Date) {
  const title = normalize(source.title);
  const location = normalize(source.location ?? "");
  const text = normalize(source.title + " " + source.description);
  const hasTerm = (term: string) => containsPhrase(text, normalize(term));
  const mode = source.work_mode === "remote";
  const remoteOnly = !incompatibleMode.test(text + " " + location);
  const ph = places.test(location) || eligibleCountry.test(text);
  const restricted = restriction.test(text + " " + location) || excludedCountry.test(text + " " + location);
  const part = hasTerm("part time");
  const full = hasTerm("full time");
  const mixed = part && full && !options.test(text) && !/\b(?:part[ -]?time\s*\/\s*full[ -]?time|full[ -]?time\s*\/\s*part[ -]?time)\b/i
    .test(source.title + " " + source.description);
  const role = isDiscoveryJobTitle(source.title, source.description);
  const candidates = rules.filter(rule => rule.enabled && rule.target_titles.some(target =>
    containsPhrase(title, normalize(target)) || isDiscoveryJobTitle(target)));
  const satisfies = (rule: MatchRule) => rule.required_keywords.every(hasTerm) && !rule.excluded_keywords.some(hasTerm)
    && (!rule.work_modes.length || rule.work_modes.includes("remote"))
    && (!rule.locations.length || rule.locations.some(place => places.test(normalize(place)) || containsPhrase(location, normalize(place))));
  // Prefer a valid rule over an exclusion. Keep the oldest stable tiebreak of qualification.
  candidates.sort((a, b) => Number(satisfies(b)) - Number(satisfies(a)) || a.min_match_score - b.min_match_score
    || a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
  const rule = candidates[0] ?? null;
  const { score, evidence } = coverage(source, cv ?? { skills: [], experience: [], projects: [] });
  const requirements = evidence.distinct_requirements;
  const matched = requirements.filter(item => item.cv_reference);
  const measurable = !!cv && !evidence.empty_requirement_set;
  const verified = source.is_current && source.availability === "open";
  const expired = source.availability === "closed" || (!!source.expires_at && source.expires_at <= now);
  const schedule = !negated.test(text) && !forbidden.test(text);
  const threshold = Math.max(70, rule?.min_match_score ?? 70);
  const hard = {
    web_role: role, part_time: part && schedule && !mixed, remote: mode && remoteOnly, ph_eligible: ph && !restricted,
    enabled_rule: !!rule && satisfies(rule), active_cv: !!cv, requirements: !!requirements.length,
    availability: verified && !expired, threshold: measurable && score >= threshold,
  };
  function decision(status: DiscoveryStatus, reason: string) {
    return {
      rule_id: rule?.id ?? null, rule_version: rule?.version ?? null,
      status, reason, score: measurable ? score : null,
      evidence: {
        policy_version: discoveryPolicyVersion, scorer_version: evidence.scorer_version, threshold, hard_checks: hard,
        preferred_location: preferred.test(location), flexible: /\b(?:flexible (?:hours|schedule)|flexitime|flexi time)\b/.test(text),
        matched_skills: matched.map(item => item.name), missing_skills: requirements.filter(item => !item.cv_reference).map(item => item.name),
        experience_references: [...new Set(matched.filter(item => item.cv_kind !== "skill").map(item => item.cv_reference))],
        concerns: [
          ...Object.entries(hard).filter(([, passed]) => !passed).map(([key]) => key),
          ...(/\b\d{1,2}\+? years? (?:of )?(?:relevant |professional )?experience\b/.test(text) ? ["experience_duration_unverified"] : []),
        ],
      },
    };
  }
  if (expired) return decision("expired", "closed_or_expired");
  if (!role) return decision("excluded", "unrelated_role");
  if (!schedule || (!part && full)) return decision("excluded", "incompatible_employment");
  if (restricted) return decision("excluded", "country_restriction");
  if (!remoteOnly || (source.work_mode && !mode)) return decision("excluded", "incompatible_mode");
  if (!part || mixed) return decision("incomplete", mixed ? "conflicting_schedule" : "missing_part_time");
  if (!mode) return decision("incomplete", "missing_work_mode");
  if (!ph) return decision("incomplete", "missing_ph_eligibility");
  if (!rules.some(item => item.enabled)) return decision("incomplete", "missing_rule");
  if (!hard.enabled_rule) return decision("excluded", "rule_exclusion");
  if (!cv) return decision("incomplete", "missing_cv");
  if (!measurable) return decision("incomplete", "missing_requirements");
  if (!hard.threshold) return decision("below_threshold", "insufficient_coverage");
  if (!verified) return decision("provisional", "unverified_opening");
  return decision("qualified", "meets_criteria");
}
