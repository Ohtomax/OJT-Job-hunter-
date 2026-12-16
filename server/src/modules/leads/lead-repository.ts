import type { PoolClient } from "pg";
import { defaultLeadFilters, filtersSchema, type LeadModule } from "./lead-input.js";

export async function readPreferences(db: PoolClient, module: LeadModule) {
  const result = (await db.query<{ version: string; filters: unknown }>(
    "select version,filters from app.lead_preferences where module=$1", [module])).rows[0];
  const filters = filtersSchema.parse({ ...defaultLeadFilters, ...(result?.filters ?? {}) });
  return { ...filters, module, version: Number(result?.version ?? 1) };
}

type LeadRow = Record<string, unknown> & {
  id: string; version: string; module: LeadModule; state: string; purge_at: Date;
  budget_currency: string | null; budget_basis: string | null; budget_min: string | null; budget_max: string | null;
};
const fitRank = (alias: "l" | "a") =>
  `case ${alias}.ai_review->>'fit' when 'strong' then 3 when 'possible' then 2 when 'weak' then 0 else 1 end`;
const summary = `l.id,l.version,l.module,l.title,l.budget_currency,l.budget_basis,l.budget_min::text,l.budget_max::text,
    l.ai_review->>'fit' as ai_fit,l.priority,l.decision,l.state,l.availability,l.first_matched_at,l.action_at,l.posted_at,l.expires_at,l.follow_up_at,l.purge_at,
    array(select distinct o.source_id from app.lead_origins o where o.lead_id=l.id and o.user_id=l.user_id) as source_ids`;

function projection(row: LeadRow) {
  const { budget_currency, budget_basis, budget_min, budget_max, purge_at, ...rest } = row;
  if (row.state === "do_not_contact") {
    return { id: row.id, version: Number(row.version), module: row.module, state: row.state, expires_at: purge_at };
  }
  return {
    ...rest, id: row.id, version: Number(row.version),
    budget: budget_currency && budget_min !== null
      ? { currency: budget_currency, basis: budget_basis, min: budget_min, max: budget_max } : null,
  };
}

export async function readLead(db: PoolClient, id: string) {
  const row = (await db.query<LeadRow>(`select ${summary},l.excerpt,l.skills,l.match_reasons,l.contact_instruction,l.review_flags,
    l.ai_review - 'skills_digest' as analysis,
    (select o.link from app.lead_origins o where o.user_id=l.user_id and o.lead_id=l.id
      order by o.observed_at desc,o.id desc limit 1) as link,
    case when l.draft_text is not null then jsonb_build_object('text',l.draft_text,'origin',l.draft_origin,'needs_review',l.draft_needs_review)
      end as draft from app.leads l where l.id=$1`, [id])).rows[0];
  return row ? projection(row) : undefined;
}

type LeadQuery = { module: LeadModule; source_id?: string; decision?: string; state?: string; q?: string; due?: string; limit: number; anchor?: string };

export async function listLeads(db: PoolClient, query: LeadQuery) {
  const result = await db.query<LeadRow>(`select ${summary} from app.leads l
    join app.profiles p on p.user_id=l.user_id
    where l.module=$1 and ($2::uuid is null or exists (
      select from app.lead_origins o where o.lead_id=l.id and o.user_id=l.user_id and o.source_id=$2
    )) and ($3::text is null or l.decision=$3) and ($4::text is null or l.state=$4)
    and ($3::text is distinct from 'matched' or (l.availability<>'closed'
        and (l.expires_at is null or l.expires_at>statement_timestamp())))
    and ($5::text is null or position(lower($5) in lower(coalesce(l.title,'')||' '||coalesce(l.excerpt,'')))>0)
    and ($6::text is null or $6=case
      when l.follow_up_at is null then 'none' when l.follow_up_at<statement_timestamp() then 'overdue'
      when (l.follow_up_at at time zone p.time_zone)::date=(statement_timestamp() at time zone p.time_zone)::date then 'today'
      else 'upcoming' end)
    and ($7::uuid is null or (${fitRank("l")},l.priority,coalesce(l.first_matched_at,'-infinity'::timestamptz),l.id) < (
      select ${fitRank("a")},a.priority,coalesce(a.first_matched_at,'-infinity'::timestamptz),a.id
      from app.leads a where a.id=$7 and a.module=l.module
    ))
    order by ${fitRank("l")} desc,l.priority desc,coalesce(l.first_matched_at,'-infinity'::timestamptz) desc,l.id desc limit $8`,
  [query.module, query.source_id ?? null, query.decision ?? null, query.state ?? null, query.q ?? null,
    query.due ?? null, query.anchor ?? null, query.limit]);
  return result.rows.map(projection);
}
