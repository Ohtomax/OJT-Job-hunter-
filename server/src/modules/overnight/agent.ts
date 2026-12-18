import type { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { ChatgptPlan } from "../../integrations/chatgpt-plan.js";
import { InferenceError } from "../../integrations/chatgpt-response.js";
import { assessmentInput, assessmentResult, chooseRoles, fitInstructions, planInput, planningInstructions } from "../job-ai/discovery-policy.js";
import { discoveryStore, type Approval } from "../job-ai/discovery-store.js";
import { analysisInstructions, minimizedEvidence, validateAnalysis } from "../leads/lead-analysis.js";
import { createOvernightOpportunities, projectSkills } from "./opportunities.js";
import { createOvernightStore, evidenceSelection, startSettings, type Claim } from "./store.js";

type Provider = Pick<ChatgptPlan,"connected"|"generate">;
const control = z.strictObject({ generation:z.int().positive(), action:z.enum(["pause","resume","stop","run_now"]) });
const consent = z.strictObject({ generation:z.int().positive(), sharing:z.literal(true), evidence:evidenceSelection });
const unavailable = () => new HttpError(409,"overnight_ai_unavailable","Connect ChatGPT before authorizing AI for this run.");
const invalid = () => new HttpError(422,"overnight_invalid","Check the run settings and the selected résumé evidence.");
const spent = Symbol("budget exhausted");

export function createOvernightAgent(pool: Pick<Pool,"connect">, userId: string, provider: Provider | undefined, restoreHold: boolean, mailAlerts: boolean) {
  const store = createOvernightStore(pool,userId,restoreHold,mailAlerts);
  const opportunities = createOvernightOpportunities(store);
  const jobs = discoveryStore(pool,userId,false);
  let authority: { id:string; generation:number; evidence:string[]; cancel:AbortController } | undefined;
  let timer: NodeJS.Timeout | undefined;
  let active = false;
  let controlPending = 0;
  let enabled = false;
  const connected = () => !!provider?.connected(userId);
  function revoke(id?: string) {
    if (!authority || (id && authority.id !== id)) return;
    authority.cancel.abort();
    authority = undefined;
  }
  function grant(id: string, generation: number, evidence: string[]) {
    revoke();
    authority = { id,generation,evidence:[...evidence].sort(),cancel:new AbortController() };
  }
  function wake(wait = 15_000) {
    if (!enabled || timer) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick().catch(() => { /* A transient database failure leaves durable state for the next check. */ }).finally(wake);
    },wait);
    timer.unref();
  }
  function schedule() { enabled = !restoreHold; wake(); }
  function runSoon() {
    enabled = !restoreHold;
    clearTimeout(timer);
    timer = undefined;
    wake(100);
  }
  async function start(body: unknown) {
    const parsed = startSettings.safeParse(body);
    if (!parsed.success) throw invalid();
    if (parsed.data.sharing && !connected()) throw unavailable();
    controlPending++;
    try {
      const run = await store.start(parsed.data);
      if (parsed.data.evidence) grant(run.id,run.generation,parsed.data.evidence);
      runSoon();
      return {id:run.id};
    } finally { controlPending--; }
  }
  async function command(id: string, body: unknown) {
    const parsed = control.safeParse(body);
    if (!parsed.success) throw invalid();
    const { action, generation } = parsed.data;
    await store.command(id,action,generation);
    if (action === "pause" || action === "stop") revoke(id);
    if (action === "run_now" || action === "resume") runSoon();
    else schedule();
  }
  async function authorize(id: string, body: unknown) {
    const parsed = consent.safeParse(body);
    if (!parsed.success) throw invalid();
    if (!connected()) throw unavailable();
    controlPending++;
    try {
      const run = await store.authorize(id,parsed.data.generation,parsed.data.evidence);
      grant(id,run.generation,parsed.data.evidence);
      schedule();
    } finally { controlPending--; }
  }
  async function runAi(claim: Claim) {
    const selection = authority;
    if (!selection || selection.id !== claim.run.id || selection.generation !== claim.run.generation || !provider) {
      return { roles:[], reason:"ai_confirmation_required" };
    }
    const { run } = claim;
    const signal = AbortSignal.any([selection.cancel.signal,AbortSignal.timeout(Math.max(1,+run.ends_at-Date.now()))]);
    const valid = () => authority === selection && !signal.aborted && connected();
    const approval: Approval = { cv:run.settings.cv,rule:run.settings.rule,version:run.settings.version,
      evidence:selection.evidence,include_targets:false,prepare_letters:run.settings.prepare ? true : undefined };
    let reason: string | null = null;
    const {skills,digest} = projectSkills(selection.evidence);
    const recent = await store.tx(async db => (await db.query<{titles:string[];found:number;added:number}>(
      `select roles as titles,found,added from (select roles,found,added,started_at from app.overnight_cycles
        where run_id=$1 and finished_at is not null order by started_at desc limit 4) h order by started_at`,[run.id])).rows);
    const rule = await store.tx(db => store.inputs(db,run.settings,selection.evidence));
    let roles: string[] = [];
    async function request(kind: "planning" | "assessment", instructions: string, body: unknown,
      target?: { mode?: "lead_analysis"; current: (db: PoolClient) => Promise<boolean> }) {
      for (let attempt=0; attempt<2; attempt++) {
        if (!valid()) throw unavailable();
        if (!await store.spend(claim,kind,target?.current)) return spent;
        if (!valid()) throw unavailable();
        try { return await provider!.generate(userId,instructions,body,target?.mode,signal); }
        catch(error) {
          if (attempt || !valid() || !(error instanceof InferenceError) || !error.retryable) throw error;
          await delay(5_000,undefined,{signal});
        }
      }
      return spent;
    }
    function softFailure(error: unknown) {
      if (error instanceof HttpError && ["invalid_plan","invalid_assessment","overnight_item_changed"].includes(error.code)) return error.code;
      if (error instanceof InferenceError && (error.retryable || ["invalid_response","request_rejected"].includes(error.category))) return error.category;
      if (error instanceof HttpError && error.code === "chatgpt_generation_pending") return "provider_busy";
      return null;
    }
    try {
      const context = planInput(selection.evidence,recent,rule.target_titles);
      if (context.roles.length) {
        try {
          const raw = await request("planning",planningInstructions,context);
          if (raw !== spent && valid()) roles = chooseRoles(raw,context);
        } catch(error) {
          reason = softFailure(error);
          if (!reason) throw error;
        }
      }
      const attempted: string[] = [];
      for (let i=0; i<4 && valid(); i++) {
        try {
          // Alternate modules so a busy board cannot starve project assessment.
          const project = i%2 && skills.length ? await opportunities.nextProject(claim,digest,attempted) : undefined;
          const job = project ? undefined : await opportunities.nextJob(claim,roles,selection.evidence,attempted);
          const lead = project ?? (!job && skills.length ? await opportunities.nextProject(claim,digest,attempted) : undefined);
          if (lead) {
            attempted.push(lead.id);
            if (lead.previous) { if (valid()) await opportunities.saveProject(claim,lead,digest); continue; }
            const input = minimizedEvidence(lead,skills);
            if (!input) { reason ??= "unsupported_evidence"; continue; }
            const raw = await request("assessment",analysisInstructions,input,
              {mode:"lead_analysis",current:db=>opportunities.currentProject(db,claim,lead)});
            if (raw === spent) break;
            const result = validateAnalysis(raw,input);
            if (!result) { reason ??= "invalid_assessment"; continue; }
            if (valid()) await opportunities.saveProject(claim,lead,digest,result,valid);
            continue;
          }
          if (!job) break;
          attempted.push(job.id);
          if (job.previous) {
            if (!run.settings.prepare) { if (valid()) await opportunities.existingJob(claim,job,selection.evidence); continue; }
            // The existing store permits a letter only for a current recommendation.
            const prior = await opportunities.existingJob(claim,job,selection.evidence);
            if (prior?.recommendation === "recommend" && !prior.prepared && valid()) {
              await jobs.prepareExisting(approval,job,valid,db => opportunities.saveJob(db,claim,job,"recommend",true));
            }
            continue;
          }
          const input = assessmentInput(job,selection.evidence);
          if (!input) { reason ??= "unsupported_evidence"; continue; }
          const raw = await request("assessment",fitInstructions,input,{current:db=>opportunities.currentJob(db,claim,job)});
          if (raw === spent) break;
          const result = assessmentResult(raw,input);
          if (valid()) await jobs.saveResult(approval,job,result,valid,db => opportunities.saveJob(db,claim,job,
            result.recommendation,run.settings.prepare && result.recommendation === "recommend"));
        } catch(error) {
          const issue = softFailure(error);
          if (!issue) throw error;
          reason ??= issue;
        }
      }
      if (!connected()) throw unavailable();
    } catch(error) {
      if (signal.aborted) return {roles,reason:"ai_interrupted"};
      if (error instanceof HttpError && ["overnight_changed","overnight_paused","overnight_inputs_changed"].includes(error.code)) throw error;
      const limited = error instanceof HttpError && error.code === "chatgpt_usage_limit";
      const disconnected = !connected() || (error instanceof HttpError && error.code === "chatgpt_disconnected");
      const state = limited ? "limited" : disconnected ? "disconnected" : "unavailable";
      await store.aiState(claim,state);
      if (authority === selection) revoke(run.id);
      reason = `ai_${state}`;
    }
    return {roles,reason};
  }
  async function tick() {
    if (active || controlPending || restoreHold) return;
    active = true;
    try {
      if (authority && !connected()) {
        const current = authority;
        revoke();
        await store.aiState({run:{id:current.id,generation:current.generation}},"disconnected");
      }
      const claim = await store.claim(authority);
      if (!claim) return;
      await opportunities.collect(claim);
      const {roles,reason} = claim.run.ai_state === "authorized" ? await runAi(claim) :
        {roles:[],reason:claim.run.ai_state === "off" ? null : `ai_${claim.run.ai_state}`};
      await store.finish(claim,roles,reason);
    } catch(error) {
      if (!(error instanceof HttpError && ["overnight_changed","overnight_paused","overnight_inputs_changed"].includes(error.code))) throw error;
    } finally { active = false; }
  }
  async function status(id?: string) {
    const {history,selected,cycles,sources} = await store.status(id);
    const summary = (run: typeof selected & {}) => ({id:run.id,state:run.state,generation:run.generation,
      starts:run.started_at,ends:run.ends_at,finished:run.finished_at,next:run.state === "running" && run.due_at<run.ends_at ? run.due_at : null,
      platforms:run.settings.platforms,ai:run.ai_state === "authorized"
        && (authority?.id !== run.id || authority.generation !== run.generation) ? "confirmation_required" : run.ai_state,
      sharing:run.settings.sharing,prepare:run.settings.prepare,
      planned:run.planning_attempts,analyzed:run.assessment_attempts});
    const report = selected ? await opportunities.report(selected) : null;
    if (restoreHold && report) report.items = [];
    return { ready:!restoreHold,connected:connected(),sources,history:history.map(summary),
      run:selected ? summary(selected) : null,cycles,
      report };
  }
  function stop() { enabled=false; clearTimeout(timer); timer=undefined; revoke(); }
  async function disconnect() {
    if (!authority) return;
    const current = authority;
    revoke();
    await store.aiState({run:{id:current.id,generation:current.generation}},"disconnected");
  }
  return {status,start,command,authorize,tick,schedule,stop,disconnect};
}

export function mountOvernightAgent(router: Router, agent: ReturnType<typeof createOvernightAgent>) {
  function id(value: unknown) {
    if (value === undefined) return undefined;
    const parsed = z.uuid().safeParse(value);
    if (!parsed.success) throw invalid();
    return parsed.data;
  }
  router.post("/chatgpt/connect",async (_req,_res,next) => { await agent.disconnect().catch(() => {}); next(); });
  router.delete("/chatgpt/connection",async (_req,_res,next) => { await agent.disconnect().catch(() => {}); next(); });
  router.get("/overnight",async (req,res) => { res.json(await agent.status(id(req.query.run))); });
  router.post("/overnight",async (req,res) => { res.status(201).json(await agent.start(req.body)); });
  router.patch("/overnight/:id",async (req,res) => { await agent.command(id(req.params.id)!,req.body); res.sendStatus(204); });
  router.post("/overnight/:id/approval",async (req,res) => { await agent.authorize(id(req.params.id)!,req.body); res.sendStatus(204); });
}
