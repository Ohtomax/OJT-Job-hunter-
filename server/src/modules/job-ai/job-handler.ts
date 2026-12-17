import type { Pool, PoolClient } from "pg";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";
import type { ChatgptPlan } from "../../integrations/chatgpt-plan.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import { readReviewContext } from "../applications/review-repository.js";
import { createApplicationReview } from "../applications/review-service.js";
import { applicationBlock, deadline, openConsent } from "./auto-apply.js";
import { assess, assessmentInput, assessmentInstructions, eligible } from "./assessment.js";
import type { Handler } from "./job-ai-router.js";
import { currentTargets, type SearchRun } from "./search-session.js";
import { alertTargets } from "./options.js";
import { liveLicenses, mergeHits, reconcileHits, searchWeb, verifiedListing, type License, type SearchResults } from "./web-search.js";

const changed = () => new HttpError(409,"evidence_changed","Review the latest application and job details.");
type Match = { id: string; version: number; current_draft_id: string; hold_reason: string | null; job_ai_run: string | null;
  first_seen_at: Date; match_score: number; platform: string; adapter_id: string;
  title: string; description: string; work_mode: string | null; location: string | null; availability: string };

async function candidates(db: PoolClient, run: SearchRun, licenses: License[], visited: string[]) {
  return (await db.query<Match>(`select a.id,a.version::int,a.current_draft_id,a.hold_reason,a.job_ai_run,
    o.first_seen_at,a.match_score,l.platform,l.adapter_id,l.title,l.description,l.location,l.work_mode,l.availability
    from app.applications a join app.listing_sources l on l.user_id=a.user_id and l.id=a.selected_source_id
    join app.opportunities o on o.user_id=a.user_id and o.id=a.opportunity_id
    left join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
    join app.drafts d on d.user_id=a.user_id and d.id=a.current_draft_id
    where ${verifiedListing} and a.rule_id=$2 and a.rule_version=$3 and a.cv_version_id=$4
      and a.workflow in ('needs_review','portal_ready') and not a.id=any($5::uuid[])
      and a.match_score>0 and d.created_by='worker' and not d.document_review_required
      and l.application_method is not null and a.match_score >= $6
      and not exists(select from app.job_ai_findings f where f.user_id=a.user_id and f.application_id=a.id)
    order by a.match_score desc,a.created_at desc,a.id limit 25`,
    [liveLicenses(licenses),run.rule.id,run.rule.version,run.cv,visited,run.rule.min_match_score])).rows;
}

export function createJobHandler(pool: Pick<Pool,"connect">, owner: string, plan: ChatgptPlan | undefined,
  licenses: License[], storage?: CandidateStorage): Handler {
  const tx = createCandidateTransaction(pool);
  const identity = { userId: owner };
  const review = createApplicationReview(pool, storage);
  const visited: string[] = [];
  let results: SearchResults = { checked: null, partial: false, hits: [] };
  let drafted = 0, skipped = 0, queued = 0;
  let consent: Awaited<ReturnType<typeof openConsent>> | undefined;
  let automatic: { run: string; until: Date; cap: number } | undefined;
  let reasons: Record<string, number> = {};
  function skip(reason: string) {
    skipped++;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
  }
  async function deliveries() {
    const id = automatic?.run;
    if (!id) return;
    return tx(identity, async db => (await db.query<{
      pending: number; submitted: number; uncertain: number; held: number;
    }>(`select count(*) filter (where a.workflow in ('queued','sending'))::int as pending,
      count(*) filter (where d.state='accepted')::int as submitted,
      count(*) filter (where d.state='unknown')::int as uncertain,
      count(*) filter (where a.workflow in ('needs_review','closed'))::int as held
      from app.job_auto_intents i join app.applications a on a.user_id=i.user_id and a.id=i.application_id
      left join app.dispatches d on d.user_id=i.user_id and d.application_id=i.application_id and d.draft_id=i.draft_id
      where i.run_id=$1`, [id])).rows[0]);
  }
  return {
    deliveries,
    async release() {
      const current = consent;
      consent = undefined;
      await current?.close();
    },
    results: () => ({ ...results, drafted, skipped, queued, ...(automatic && {
      automatic: { until: automatic.until, cap: automatic.cap, reasons },
    }) }),
    recent: () => tx(identity, async db => (await db.query(`select a.id,o.title,o.company,a.match_score,
      a.workflow,a.hold_reason,a.applied_at,f.assessment->>'fit' as fit
      from app.job_ai_findings f join app.applications a on a.user_id=f.user_id and a.id=f.application_id
        and a.current_draft_id=f.draft_id
      join app.opportunities o on o.user_id=a.user_id and o.id=a.opportunity_id
      where f.user_id=app.current_workspace() order by f.created_at desc,a.id limit 20`)).rows),
    async bind(run) {
      await tx(identity, async db => {
        const bound = await db.query(`insert into app.job_ai_guards(user_id,rule_id,rule_version,run_id)
          select r.user_id,r.id,r.version,$3 from app.rules r join app.profiles p on p.user_id=r.user_id
          where r.id=$1 and r.version=$2 and r.enabled and p.active_cv_version_id=$4
          on conflict(user_id,rule_id) do update set rule_version=excluded.rule_version,run_id=excluded.run_id`,
        [run.rule.id,run.rule.version,run.id,run.cv]);
        if (!bound.rowCount) throw changed();
      });
      consent = run.auto_apply ? await openConsent(pool, run.id) : undefined;
      automatic = run.auto_apply ? { run: run.id, until: new Date(deadline(run)), cap: run.auto_apply.daily_cap } : undefined;
      reasons = {};
      results = { checked: null, partial: false, hits: [] };
      visited.length = drafted = skipped = queued = 0;
    },
    async search(run, valid) {
      if (!plan) throw changed();
      const page = await searchWeb(plan,owner,run.criteria,run.targets);
      if (!valid()) return;
      const hits = await tx(identity, async db => {
        const check = await db.query(`select 1 from app.rules r join app.profiles p on p.user_id=r.user_id
          where r.id=$1 and r.version=$2 and r.enabled and p.active_cv_version_id=$3
            and not (app.get_automation_settings()).discovery_paused`, [run.rule.id,run.rule.version,run.cv]);
        if (!check.rowCount) throw changed();
        if (run.targets?.length && !currentTargets(run.targets, await alertTargets(db, run.targets.map(row => row.id)))) throw changed();
        return reconcileHits(db,run,mergeHits(results.hits,page.hits),licenses);
      }).catch(error => {
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, "local_database", "Local matching failed.");
      });
      if (valid()) results = { hits, partial: page.partial, checked: new Date().toISOString() };
    },
    async analyze(run, valid, charge) {
      if (!plan) throw changed();
      if (run.auto_apply && !consent?.valid()) throw changed();
      if (visited.length >= 500) throw changed();
      const selected = await tx(identity, async db => {
        const rows = await candidates(db,run,licenses,visited);
        for (const row of rows) {
          const block = run.auto_apply && applicationBlock(run, row);
          if (block || !eligible(run,row)) { skip(block || "criteria"); visited.push(row.id); continue; }
          const context = await readReviewContext(db,row.id,row.version,"edit");
          if (run.auto_apply && (context.source.instructions.questions?.length || context.draft?.portal_answers.length)) {
            skip("requires_answers"); visited.push(row.id); continue;
          }
          const input = assessmentInput(context,run,row.location);
          if (!input || !context.rule_current || !context.draft || context.draft.source_snapshot.content_hash !== context.source.content_hash) {
            skip("evidence"); visited.push(row.id); continue;
          }
          return { row, context, input };
        }
        return rows.length === 25;
      });
      if (typeof selected === "boolean" || !valid()) return !!selected;
      const { row, input, context } = selected;
      charge();
      const raw = await plan.generate(owner, assessmentInstructions, input);
      if (!valid()) return false;
      const result = assess(raw,input,context);
      visited.push(row.id);
      if (!result) { skip("evidence"); return true; }
      const edited = await review.edit(identity,row.id,
        { expected_version: row.version, cover_letter: result.cover_letter, body: result.body },
        async (db, draft, hash) => {
          if (!valid() || hash !== context.source.content_hash) throw changed();
          const { rows: [check] } = await db.query<{ mailbox: boolean }>(`select exists(
            select from app.gmail_connections g where g.user_id=l.user_id and g.state='connected') as mailbox
            from app.listing_sources l left join app.discovery_sources s on s.user_id=l.user_id and s.adapter_id=l.adapter_id
            where ${verifiedListing} and l.id=$2 and l.version=$3`,
          [liveLicenses(licenses),context.source.id,context.source.version]);
          if (!check) throw changed();
          const license = licenses.find(item => item.id === row.adapter_id);
          const authorized = !run.auto_apply || (license && consent?.valid() && Date.now() < deadline(run));
          const send = !!authorized && run.sending && result.canQueue && row.job_ai_run === run.id && check.mailbox
            && row.hold_reason === "ai_review" && row.availability === "open";
          const { rows: [saved] } = await db.query<{ state: string }>(
            "select app.finish_job_ai_review($1,$2,$3,$4,$5,$6) as state",
            [row.id,row.current_draft_id,draft,run.id,JSON.stringify(result.findings),send]);
          if (run.auto_apply && saved.state === "queued") {
            if (!consent?.valid() || !license || !send) throw changed();
            await db.query(`insert into app.job_auto_intents
              (user_id,application_id,draft_id,run_id,source_version,daily_cap,backend_pid,mailbox_id,valid_until)
              values ($1,$2,$3,$4,$5,$6,$7,$8,least($9::timestamptz,$10::timestamptz))`,
              [owner,row.id,draft,run.id,context.source.version,run.auto_apply.daily_cap,consent.pid,run.mailbox,
                new Date(deadline(run)),license.until ?? null]);
          }
          if (!valid() || saved.state === "changed") throw changed();
        });
      drafted++;
      if (edited.application.workflow_state === "queued") queued++;
      else if (run.auto_apply) skip(context.source.application_method === "external_portal" ? "unsupported_portal"
        : result.findings.fit !== "recommend" ? "ai_review" : "delivery_checks");
      return true;
    },
  };
}
