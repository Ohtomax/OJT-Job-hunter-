import { createHash } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import { jobAlertChannels, jobSearchPages } from "../../integrations/source-catalog.js";
import { listSources, sourceProjection } from "../discovery/discovery-repository.js";
import { searchOptions } from "../job-ai/options.js";
import { safeText } from "../job-ai/search-session.js";
import { dueCycle } from "./schedule.js";

const platform = z.enum(["linkedin", "jobstreet", "freelancer"]);
export const evidenceSelection = z.array(z.string().min(3).max(340).refine(safeText)).min(1).max(30)
  .refine(items => new Set(items).size === items.length);
export const startSettings = z.strictObject({
  platforms: z.array(platform).min(1).max(3).refine(items => new Set(items).size === items.length),
  hours: z.int().min(1).max(24).default(8), interval: z.int().min(15).max(240).default(60),
  minimum: z.int().min(70).max(100).default(70),
  cv: z.uuid(), rule: z.uuid(), version: z.int().positive(),
  evidence: evidenceSelection.optional(), sharing: z.boolean().default(false), prepare: z.boolean().default(false),
}).refine(value => value.sharing ? !!value.evidence : !value.evidence && !value.prepare);
export type StartSettings = z.infer<typeof startSettings>;
type Source = { id: string; version: number };
export type Settings = Omit<StartSettings,"evidence"> & { sources: Source[]; selection: string | null; freelanceVersion: string };
export type Run = { id: string; state: "running" | "paused" | "stopped" | "complete"; generation: number;
  settings: Settings; started_at: Date; ends_at: Date; due_at: Date; finished_at: Date | null;
  ai_state: "off" | "authorized" | "confirmation_required" | "disconnected" | "limited" | "unavailable";
  planning_attempts: number; assessment_attempts: number };
export type Cycle = { id: string; run_id: string; generation: number; state: string; missed: number; roles: string[];
  found: number; added: number; reason: string | null; started_at: Date; finished_at: Date | null };
export type Claim = { run: Run; cycle: Cycle };
const minute = 60_000;
export const selectionDigest = (evidence: string[]) => createHash("sha256").update(JSON.stringify([...evidence].sort())).digest("hex");
const changed = () => new HttpError(409,"overnight_changed","The run or its settings changed. Open the latest report.");
const sourceAdapters = new Set<string>(["freelancer_web",...jobSearchPages.map(item => item.id),...jobAlertChannels.map(item => item.id)]);

// Every selection joins the stored source revision to current permission and scope.
export const scopedSources = `select s.* from app.discovery_sources s
  join jsonb_to_recordset($1::jsonb) p(id uuid, version bigint) on p.id=s.id and p.version=s.version
  where s.user_id=app.current_workspace() and not s.simulated and s.enabled and s.suspended_reason is null
    and s.reviewed_at<=statement_timestamp() and (s.expires_at is null or s.expires_at>statement_timestamp())
    and not exists (select from app.discovery_runs b where s.method='browser' and b.user_id=s.user_id
      and b.source_id=s.id and b.source_revision=s.version and b.status='failed' and b.reason in
        ('browser_login_required','browser_challenge','browser_layout_unavailable','provider_authorization_required',
          'source_redirect_denied','source_review_unavailable'))`;

export function createOvernightStore(pool: Pick<Pool,"connect">, userId: string, restoreHold: boolean, mailAlerts: boolean) {
  const transaction = createCandidateTransaction(pool);
  const tx = <T>(fn: (db: PoolClient) => Promise<T>) => transaction({userId},fn);
  async function sources(db: PoolClient) {
    return (await listSources(db,{limit:200})).filter(row => !row.simulated && (sourceAdapters.has(row.adapter_id)
      || (row.module === "freelancer" && row.platform === "freelancer" && row.method === "alert")))
      .map(row => {
        const projected = sourceProjection(row,restoreHold);
        return { id: row.id, version: Number(row.version), platform: row.platform, name: row.name, method: row.method,
          health: projected.health, coverage: projected.coverage, next: projected.next_check_at,
          reason: projected.reason, available: row.enabled && projected.health !== "blocked"
            && (row.method !== "alert" || row.module !== "jobs" || mailAlerts) };
      });
  }
  async function preferences(db: PoolClient) {
    return (await db.query<{version:string}>(`select version::text from app.lead_preferences
      where user_id=app.current_workspace() and module='freelancer'`)).rows[0]?.version ?? "1";
  }
  async function inputs(db: PoolClient, settings: Pick<Settings,"cv"|"rule"|"version">, evidence?: string[]) {
    const options = await searchOptions(db,false);
    if (restoreHold || options.paused) throw new HttpError(409,"overnight_paused","Discovery is paused in Automation Center.");
    const rule = options.rules.find(item => item.id === settings.rule && item.version === settings.version);
    if (options.cv !== settings.cv || !rule || evidence?.some(item => !options.evidence.includes(item))) {
      throw new HttpError(409,"overnight_inputs_changed","Select the current résumé, rule, and résumé evidence.");
    }
    return rule;
  }
  async function expire(db: PoolClient) {
    await db.query(`update app.overnight_runs set state='complete',finished_at=ends_at,generation=generation+1
      where finished_at is null and ends_at<=clock_timestamp()`);
    await db.query(`update app.overnight_cycles c set state='interrupted',finished_at=clock_timestamp(),reason='cycle_interrupted'
      from app.overnight_runs r where r.user_id=c.user_id and r.id=c.run_id and c.finished_at is null
        and (r.state<>'running' or c.generation<>r.generation or c.lease_until<=clock_timestamp())`);
  }
  function start(value: StartSettings) {
    return tx(async db => {
      await expire(db);
      await inputs(db,value,value.evidence);
      const selected = (await sources(db)).filter(row => row.available && value.platforms.some(item => item === row.platform));
      if (!selected.length) throw new HttpError(409,"overnight_sources_required","Enable at least one permitted source in Sources.");
      const { evidence, ...options } = value;
      const settings: Settings = { ...options, sources: selected.map(({id,version}) => ({id,version})),
        selection: evidence ? selectionDigest(evidence) : null, freelanceVersion: await preferences(db) };
      await db.query(`delete from app.overnight_runs where finished_at<clock_timestamp()-interval '30 days'`);
      const { rows: [run] } = await db.query<Run>(`insert into app.overnight_runs(user_id,settings,ends_at,due_at,ai_state)
        values(app.current_workspace(),$1,clock_timestamp()+make_interval(hours=>$2),clock_timestamp(),$3)
        on conflict (user_id) where finished_at is null do nothing returning *`,
      [JSON.stringify(settings),value.hours,value.sharing ? "authorized" : "off"]);
      if (!run) throw new HttpError(409,"overnight_active","An overnight run is already active.");
      return run;
    });
  }
  function command(id: string, action: "pause" | "resume" | "stop" | "run_now", generation: number) {
    return tx(async db => {
      await expire(db);
      const { rows:[run] } = await db.query<Run>(`select * from app.overnight_runs where id=$1 for update`,[id]);
      if (!run || run.finished_at || run.generation !== generation) throw changed();
      if (action === "resume" || action === "run_now") await inputs(db,run.settings);
      if (action === "run_now") {
        const {rowCount} = await db.query(`update app.overnight_runs r set due_at=least(r.due_at,clock_timestamp())
          where r.id=$1 and r.state='running' and not exists (select from app.overnight_cycles c where c.run_id=r.id
            and (c.finished_at is null or c.started_at>clock_timestamp()-make_interval(mins=>$2)))`,[id,run.settings.interval]);
        if (!rowCount) throw new HttpError(409,"overnight_cadence","Wait for the current cycle or the configured interval.");
        return;
      }
      if ((action === "pause" && run.state !== "running") || (action === "resume" && run.state !== "paused")) throw changed();
      const next = action === "pause" ? "paused" : action === "resume" ? "running" : "stopped";
      await db.query(`update app.overnight_runs set state=$2,generation=generation+1,
        ai_state=case when $2 in ('paused','stopped') and ai_state='authorized' then 'confirmation_required' else ai_state end,
        finished_at=case when $2='stopped' then clock_timestamp() else null end where id=$1`,[id,next]);
      await expire(db);
    });
  }
  function authorize(id: string, generation: number, evidence: string[]) {
    return tx(async db => {
      await expire(db);
      const {rows:[run]} = await db.query<Run>(`select * from app.overnight_runs where id=$1 for update`,[id]);
      if (!run || run.finished_at || run.state !== "running" || run.generation !== generation || !run.settings.sharing
        || run.settings.selection !== selectionDigest(evidence)) throw changed();
      await inputs(db,run.settings,evidence);
      await db.query(`update app.overnight_runs set ai_state='authorized',generation=generation+1 where id=$1`,[id]);
      await expire(db);
      return { ...run, generation: run.generation + 1 };
    });
  }
  function claim(authority?: { id: string; generation: number }) {
    return tx(async db => {
      await expire(db);
      const {rows:[run]} = await db.query<Run & {now:Date}>(`select *,clock_timestamp() as now from app.overnight_runs
        where state='running' and finished_at is null for update skip locked`);
      if (!run || restoreHold) return;
      if (run.ai_state === "authorized" && (authority?.id !== run.id || authority.generation !== run.generation)) {
        await db.query(`update app.overnight_runs set ai_state='confirmation_required' where id=$1`,[run.id]);
        run.ai_state = "confirmation_required";
      }
      try { await inputs(db,run.settings); }
      catch(error) {
        if (!(error instanceof HttpError)) throw error;
        await db.query(`update app.overnight_runs set state='paused',generation=generation+1,
          ai_state=case when ai_state='authorized' then 'confirmation_required' else ai_state end where id=$1`,[run.id]);
        await expire(db);
        return;
      }
      const due = dueCycle(+run.now,+run.due_at,+run.ends_at,run.settings.interval*minute);
      if (!due) return;
      const {rows:[cycle]} = await db.query<Cycle>(`insert into app.overnight_cycles(user_id,run_id,generation,lease_until,missed)
        values(app.current_workspace(),$1,$2,clock_timestamp()+interval '12 minutes',$3)
        on conflict (user_id,run_id) where finished_at is null do nothing returning *`,[run.id,run.generation,due.missed]);
      if (!cycle) return;
      await db.query(`update app.overnight_runs set due_at=$2 where id=$1`,[run.id,new Date(due.next)]);
      return {run,cycle};
    });
  }
  async function fence(db: PoolClient, claim: Claim, ai = false) {
    const {rows:[run]} = await db.query<Run>(`select r.* from app.overnight_runs r join app.overnight_cycles c
      on c.user_id=r.user_id and c.run_id=r.id and c.generation=r.generation
      where r.id=$1 and r.generation=$2 and r.state='running' and c.id=$3 and c.state='running'
        and r.ends_at>clock_timestamp() and c.lease_until>clock_timestamp()
        and ($4=false or r.ai_state='authorized') for update of r`,
    [claim.run.id,claim.run.generation,claim.cycle.id,ai]);
    if (!run) throw changed();
    await inputs(db,run.settings);
    return run;
  }
  function spend(claim: Claim, kind: "planning" | "assessment", stillEligible?: (db: PoolClient) => Promise<boolean>) {
    const key = kind === "planning" ? "planning_attempts" : "assessment_attempts";
    const cap = kind === "planning" ? 8 : 30;
    return tx(async db => {
      await fence(db,claim,true);
      if (stillEligible && !await stillEligible(db)) {
        throw new HttpError(409,"overnight_item_changed","Posting or source changed before assessment.");
      }
      const result = await db.query(`update app.overnight_runs set ${key}=${key}+1 where id=$1 and ${key}<$2`,[claim.run.id,cap]);
      return !!result.rowCount;
    });
  }
  const aiState = (claim: {run:Pick<Run,"id"|"generation">}, state: Run["ai_state"]) => tx(async db => {
    await db.query(`update app.overnight_runs set ai_state=$3 where id=$1 and generation=$2 and finished_at is null
      and ai_state='authorized'`,[claim.run.id,claim.run.generation,state]);
  });
  const finish = (claim: Claim, roles: string[], reason: string | null) => tx(async db => {
    await fence(db,claim);
    await db.query(`update app.overnight_cycles set state=$4,finished_at=clock_timestamp(),roles=$5,reason=$6
      where run_id=$1 and generation=$2 and id=$3 and finished_at is null`,
    [claim.run.id,claim.run.generation,claim.cycle.id,reason ? "partial" : "complete",roles,reason]);
  });
  const status = (reportId?: string) => tx(async db => {
    await expire(db);
    const {rows: history} = await db.query<Run>(`select * from app.overnight_runs order by started_at desc,id limit 10`);
    const selected = reportId ? history.find(item => item.id === reportId) : history[0];
    if (reportId && !selected) throw new HttpError(404,"overnight_missing","This report is unavailable.");
    const cycles = selected ? (await db.query<Cycle>(`select * from app.overnight_cycles where run_id=$1 order by started_at,id`,[selected.id])).rows : [];
    return {history,selected,cycles,sources:await sources(db)};
  });
  return {tx,start,claim,command,authorize,fence,spend,aiState,finish,status,preferences,inputs};
}
export type OvernightStore = ReturnType<typeof createOvernightStore>;
