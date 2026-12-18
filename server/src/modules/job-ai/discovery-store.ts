import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { isDiscoveryJobTitle } from "@ojt-job-hunter/domain";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import { HttpError } from "../../http/errors.js";
import { searchOptions } from "./options.js";
import { currentTargets, safeText, type AlertTarget } from "./search-session.js";
import { postingUrl, type WebHit } from "./web-search.js";
import type { assessmentResult, CandidateJob } from "./discovery-policy.js";
import { readDiscoveryLetters } from "./discovery-letters.js";

export type Approval = {
  rule: string; version: number; cv: string; evidence: string[]; include_targets: boolean; prepare_letters?: true;
};
const changed = () => new HttpError(409, "search_changed", "Discovery inputs changed. Check the active rule and résumé.");
const selection = (run: Approval) => createHash("sha256").update(JSON.stringify(run.evidence)).digest("hex");

export function discoveryStore(pool: Pick<Pool,"connect">, userId: string, mailAlerts: boolean) {
  const tx = createCandidateTransaction(pool);
  const identity = { userId };
  async function check(db: PoolClient, run: Approval, withTargets = false) {
    const current = await searchOptions(db,false,withTargets && mailAlerts && run.include_targets);
    if (current.paused) throw new HttpError(409,"discovery_paused","Discovery paused. Resume in Automation Center.");
    const rule = current.rules.find(item => item.id === run.rule && item.version === run.version);
    if (current.cv !== run.cv || !rule
      || run.evidence.some(excerpt => !current.evidence.includes(excerpt))) throw changed();
    const seen = new Set<string>();
    const targets = (current.targets ?? []).filter(row => {
      if (!isDiscoveryJobTitle(row.title) || seen.has(row.link)
        || /\b(?:unpaid|interns?|internships?|ojt|full[ -]?time only)\b/i.test(row.title)) return false;
      seen.add(row.link);
      return true;
    }).slice(0,10);
    return { targets, titles: rule.target_titles };
  }
  function validate(run: Approval, withTargets = false) {
    return tx(identity, db => check(db, run, withTargets));
  }
  function saveHits(run: Approval, targets: AlertTarget[], hits: WebHit[], valid: () => boolean) {
    return tx(identity, async db => {
      if (!currentTargets(targets, (await check(db,run,true)).targets) || !valid()) throw changed();
      await db.query(`delete from app.discovery_web_leads where user_id=$1 and last_seen_at < now()-interval '30 days'`,[userId]);
      const result = await db.query<{ added: boolean }>(`insert into app.discovery_web_leads(user_id,url,title)
        select $1,url,title from jsonb_to_recordset($2::jsonb) as x(url text,title text)
        on conflict(user_id,url) do update set title=excluded.title,last_seen_at=statement_timestamp()
        returning first_seen_at=last_seen_at as added`,[userId,JSON.stringify(hits)]);
      if (!valid()) throw changed();
      return result.rows.filter(item => item.added).length;
    });
  }
  const recent = () => tx(identity, async db =>
    (await db.query<WebHit & { last_seen_at: Date }>(`select url,title,last_seen_at from app.discovery_web_leads
      where user_id=$1 and last_seen_at>=now()-interval '30 days' order by last_seen_at desc,id limit 30`, [userId]))
      .rows.filter(hit => postingUrl(hit.url) === hit.url && safeText(hit.title)));

  function next(run: Approval, skipped: string[]) {
    return tx(identity, async db => {
      await check(db,run);
      return (await db.query<CandidateJob & { previous: boolean }>(
        `select d.id,d.digest,l.title,l.description,l.location,d.evidence,a.match_id is not null as previous
        from app.discovery_job_decisions d join app.listing_sources l on l.user_id=d.user_id and l.id=d.listing_id
        left join app.discovery_job_assessments a on a.user_id=d.user_id and a.match_id=d.id
          and a.digest=d.digest and a.selection_hash=$6
        where d.user_id=$1 and d.eligible and d.rule_id=$2 and d.rule_version=$3 and d.cv_version_id=$4
          and not d.id=any($5::uuid[]) and (a.match_id is null or ($7 and a.recommendation='recommend'
            and a.assessment->>'letter_prepared' is distinct from 'true'))
        order by d.score desc,d.first_seen_at desc,d.id limit 1`,
        [userId,run.rule,run.version,run.cv,skipped,selection(run),!!run.prepare_letters])).rows[0];
    });
  }
  function prepareExisting(run: Approval, job: CandidateJob, valid: () => boolean, record?: (db: PoolClient) => Promise<void>) {
    return tx(identity, async db => {
      await check(db,run);
      if (!run.prepare_letters || !valid()) throw changed();
      // Keep the original assessment timestamp and do not overwrite a newer result.
      const saved = await db.query(`update app.discovery_job_assessments a
        set assessment=a.assessment||'{"letter_prepared":true}'::jsonb from app.discovery_job_decisions d
        where d.user_id=$1 and d.id=$2 and d.digest=$3 and d.eligible
          and a.user_id=d.user_id and a.match_id=d.id and a.digest=d.digest
          and a.selection_hash=$4 and a.recommendation='recommend'
          and d.rule_id=$5 and d.rule_version=$6 and d.cv_version_id=$7`,
      [userId,job.id,job.digest,selection(run),run.rule,run.version,run.cv]);
      if (!saved.rowCount || !valid()) throw changed();
      await record?.(db);
      if (!valid()) throw changed();
    });
  }
  function saveResult(run: Approval, job: CandidateJob, result: ReturnType<typeof assessmentResult>, valid: () => boolean,
    record?: (db: PoolClient) => Promise<void>) {
    return tx(identity, async db => {
      await check(db,run);
      if (!valid()) throw changed();
      const saved = await db.query(`insert into app.discovery_job_assessments
          (user_id,match_id,digest,selection_hash,recommendation,assessment)
        select d.user_id,d.id,d.digest,$4,$5,$6 from app.discovery_job_decisions d
          where d.user_id=$1 and d.id=$2 and d.digest=$3 and d.eligible
            and d.rule_id=$7 and d.rule_version=$8 and d.cv_version_id=$9
        on conflict(user_id,match_id) do update set digest=excluded.digest,selection_hash=excluded.selection_hash,
          recommendation=excluded.recommendation,assessment=excluded.assessment,assessed_at=statement_timestamp()`,
      [userId,job.id,job.digest,selection(run),result.recommendation,
        run.prepare_letters && result.recommendation === "recommend" ? { ...result, letter_prepared: true } : result,
        run.rule,run.version,run.cv]);
      if (!saved.rowCount || !valid()) throw changed();
      await record?.(db);
      if (!valid()) throw changed();
    });
  }
  const letters = (id?: string) => tx(identity, db => readDiscoveryLetters(db,userId,id));
  return { validate, saveHits, recent, next, saveResult, prepareExisting, letters };
}
