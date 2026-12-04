import { qualificationVersion, qualifyOpportunity, type MatchRule, type MatchSource } from "@ojt-job-hunter/domain";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { leaseTransaction, type JobLease } from "../queue/lease-transaction.js";

const payload = z.object({ opportunity_id: z.uuid() });
const skill = z.object({ name: z.string(), reference: z.string() });
const entry = z.object({ title: z.string(), description: z.string(), reference: z.string() });
const cvEvidence = z.object({
  skills: z.array(skill).default([]), experience: z.array(entry).default([]), projects: z.array(entry).default([]),
});

interface EvaluationLease extends JobLease { user_id: string; payload: unknown }
interface EvaluationContext { cv_id: string; parser_version: string; structured_cv: unknown; opportunity_version: string; evaluated_at: Date }

async function evaluate(db: PoolClient, owner: string, opportunity: string) {
  const context = (await db.query<EvaluationContext>(`
    select c.id as cv_id, c.structured_cv, c.parser_version, o.version as opportunity_version,
      statement_timestamp() as evaluated_at
    from app.opportunities o join app.profiles p on p.user_id=o.user_id
      join app.cv_versions c on c.user_id=p.user_id and c.id=p.active_cv_version_id
    where o.user_id=$1 and o.id=$2 and c.parse_state='ready'`, [owner, opportunity])).rows[0];
  if (!context) return;

  const { rows: sources } = await db.query<MatchSource>(`
    select id, version, title, company, platform, listing_url, description, location, work_mode, application_method,
      recruiter_email, portal_url, subject_template, cover_letter_required, instructions, is_current, availability, expires_at,
      encode(content_sha256,'hex') as content_hash,
      to_char(last_seen_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as last_seen_at
    from app.listing_sources where user_id=$1 and opportunity_id=$2 and is_current`, [owner, opportunity]);
  const { rows: rules } = await db.query<MatchRule>(`
    select id, version, name, enabled, mode, target_titles, required_keywords, excluded_keywords,
      locations, work_modes, min_match_score, daily_email_cap,
      to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as created_at
    from app.rules where user_id=$1 and enabled`, [owner]);
  const match = qualifyOpportunity(rules, sources, cvEvidence.parse(context.structured_cv), context.evaluated_at);
  if (!match) return;

  await db.query("select app.record_qualification($1,$2,$3,$4,$5,$6,$7)", [
    context.opportunity_version, context.cv_id, match.rule, match.source, {
      ...match.evidence, cv_version_id: context.cv_id, cv_parser_version: context.parser_version,
    }, match.score, qualificationVersion,
  ]);
}

export function createQualificationWorker(pool: Pick<Pool, "connect" | "query">) {
  return async function runOne() {
    const { rows } = await pool.query<EvaluationLease>("select * from app.claim_job('evaluate',90)");
    const job = rows[0];
    if (!job) return false;

    const finish = (db: PoolClient, errorCode: string | null) => db.query<{ finished: boolean }>(
      "select app.finish_job($1,$2,$3,null) as finished", [job.job_id, job.lease_token, errorCode],
    );
    try {
      await leaseTransaction(pool, job, "repeatable read")(async db => {
        const data = payload.safeParse(job.payload);
        if (data.success) await evaluate(db, job.user_id, data.data.opportunity_id);
        const { rows } = await finish(db, data.success ? null : "qualification_invalid_payload");
        if (!rows[0]?.finished) throw new Error("Qualification lease changed");
      });
    } catch {
      await leaseTransaction(pool, job)(db => db.query("select app.retry_qualification()"));
    }
    return true;
  };
}
