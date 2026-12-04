import type { PoolClient } from "pg";
import type { RuleSettings } from "./rule-validator.js";

type RuleRow = RuleSettings & { id: string; version: string; created_at: Date };

const fields = `r.id,r.name,r.enabled,r.mode,r.target_titles,r.required_keywords,r.excluded_keywords,
    r.locations,r.work_modes,r.min_match_score,r.daily_email_cap,r.version,r.created_at`;

export function toRuleResponse(row: RuleRow) {
  const version = Number(row.version);
  if (!Number.isSafeInteger(version)) throw new Error("Rule version is outside the API range.");
  return { ...row, version };
}

export async function readRule(db: PoolClient, userId: string, id: string) {
  const { rows } = await db.query<RuleRow>(`select ${fields} from app.rules r where r.user_id=$1 and r.id=$2`,
    [userId, id]);
  return rows[0];
}

export async function listRules(db: PoolClient, userId: string, anchor: string | null, take: number) {
  const { rows } = await db.query<RuleRow>(
    `select ${fields} from app.rules r where r.user_id=$1 and ($2::uuid is null or (r.created_at,r.id) < (
       select p.created_at,p.id from app.rules p where p.user_id=$1 and p.id=$2
     )) order by r.created_at desc,r.id desc limit $3`, [userId, anchor, take],
  );
  return rows;
}

export async function createRule(db: PoolClient, id: string, settings: RuleSettings, digest: Buffer) {
  const { rows } = await db.query<{ created: boolean }>("select app.create_candidate_rule($1,$2,$3) as created",
    [id, settings, digest]);
  return rows[0]?.created === true;
}

export async function readRuleCreationDigest(db: PoolClient, id: string) {
  const { rows } = await db.query<{ digest: Buffer }>("select app.candidate_rule_request_digest($1) as digest", [id]);
  return rows[0]?.digest;
}

export async function patchRule(db: PoolClient, id: string, version: number, settings: RuleSettings) {
  const { rows } = await db.query<{ updated: boolean }>("select app.patch_candidate_rule($1,$2,$3) as updated",
    [id, version, settings]);
  return rows[0]?.updated === true;
}
