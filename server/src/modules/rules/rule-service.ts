import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { provisionProfile } from "../profile/profile-repository.js";
import { createRule, listRules, patchRule, readRule, readRuleCreationDigest, toRuleResponse } from "./rule-repository.js";
import { type RulePatch, type RuleSettings, validateRule } from "./rule-validator.js";

const missingRule = () => new HttpError(404, "rule_not_found", "This rule could not be found.");
const staleVersion = () => new HttpError(409, "version_conflict", "This rule changed. Refresh and try again.");
export const invalidRuleCursor = () => new HttpError(400, "invalid_cursor", "This rule page cursor is invalid.");

export function createRuleService(pool: Pick<Pool, "connect">) {
  const run = createCandidateTransaction(pool);
  return {
    list: (candidate: CandidateIdentity, anchor: string | null, limit: number) => run(candidate, async db => {
      if (anchor && !await readRule(db, candidate.userId, anchor)) throw invalidRuleCursor();
      const rows = await listRules(db, candidate.userId, anchor, limit + 1);
      const items = rows.slice(0, limit).map(toRuleResponse);
      const last = items.at(-1);
      return { items, next_cursor: rows.length > limit && last ? Buffer.from(last.id).toString("base64url") : null };
    }),
    create: (candidate: CandidateIdentity, id: string, settings: RuleSettings) => run(candidate, async db => {
      await provisionProfile(db);
      const digest = createHash("sha256").update(JSON.stringify(settings)).digest();
      const created = await createRule(db, id, settings, digest);
      if (!created && !(await readRuleCreationDigest(db, id))?.equals(digest)) {
        throw new HttpError(409, "id_conflict", "This rule ID already belongs to a different request.");
      }
      const row = await readRule(db, candidate.userId, id);
      if (!row) throw missingRule();
      return { created, rule: toRuleResponse(row) };
    }),
    patch: (candidate: CandidateIdentity, ruleId: string, patch: RulePatch) => run(candidate, async db => {
      const row = await readRule(db, candidate.userId, ruleId);
      if (!row) throw missingRule();
      const { id, version, created_at, ...previous } = row;
      const { expected_version, ...changes } = patch;
      if (Number(version) !== expected_version) throw staleVersion();
      const settings = validateRule({ ...previous, ...changes });
      if (!await patchRule(db, ruleId, expected_version, settings)) throw staleVersion();
      const updated = await readRule(db, candidate.userId, ruleId);
      if (!updated) throw missingRule();
      return toRuleResponse(updated);
    }),
  };
}
