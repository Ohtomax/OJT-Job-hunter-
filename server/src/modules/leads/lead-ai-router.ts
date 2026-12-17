import { createHash } from "node:crypto";
import type { Router } from "express";
import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { ChatgptPlan } from "../../integrations/chatgpt-plan.js";
import { InferenceError } from "../../integrations/chatgpt-response.js";
import { leadModules, type LeadModule } from "./lead-input.js";
import { analysisConsent, analysisInstructions, minimizedEvidence, validateAnalysis, type Candidate } from "./lead-analysis.js";

type Reason = "stopped" | "request_cap" | "usage_limit" | "disconnected" | "unavailable" | "review_needed";
type LocalFailure = "read_failed" | "save_failed" | "analysis_failed";
type Failure = InferenceError["category"] | LocalFailure;
type Batch = {
  limit: number; attempted: number; completed: number; skipped: string[]; skills: string[]; digest: string;
  reason?: Reason;
  failure?: Failure;
  retry?: Pick<Candidate, "id" | "version"> & { failure: InferenceError["category"] };
};

// One local API process holds the plan connection. Consent expires with it.
// No timer or database polling runs until a user explicitly opts in.
export function createLeadAnalysis(pool: Pick<Pool, "connect">, workspace: string, plan?: ChatgptPlan, restoreHold = false) {
  const transaction = createCandidateTransaction(pool);
  const owner = { userId: workspace };
  const batches = new Map<LeadModule, Batch>();
  let timer: NodeJS.Timeout | undefined;
  let active: LeadModule | undefined;
  let last: LeadModule | undefined;

  function stop(module: LeadModule, reason: Reason = "stopped", failure?: Failure) {
    const batch = batches.get(module);
    if (!batch || batch.reason) return;
    batch.reason = reason;
    batch.retry = undefined;
    batch.failure = failure;
    batch.skills = [];
    if (![...batches.values()].some(value => !value.reason)) {
      clearTimeout(timer);
      timer = undefined;
    }
  }

  function stopAll(reason: Reason) {
    for (const module of batches.keys()) stop(module, reason);
  }

  function connected() {
    if (plan?.connected(workspace)) return true;
    stopAll("disconnected");
    return false;
  }

  function status(module: LeadModule) {
    const batch = batches.get(module);
    const state = restoreHold ? "restore_hold" : !plan ? "disabled" : !connected() ? "disconnected"
      : !batch || batch.reason === "disconnected" ? "ready"
      : batch.reason ?? (active === module ? "analyzing" : batch.retry ? "retrying" : "watching");
    const failure = state === "retrying" ? batch?.retry?.failure : state === "unavailable" ? batch?.failure : undefined;
    return { state, ...(failure && { failure }),
      limit: batch?.limit ?? 0, attempted: batch?.attempted ?? 0,
      completed: batch?.completed ?? 0, skipped: batch?.skipped.length ?? 0 };
  }

  function schedule(delay: number) {
    if (timer || active || ![...batches.values()].some(batch => !batch.reason)) return;
    timer = setTimeout(() => {
      timer = undefined;
      void tick();
    }, delay);
    timer.unref();
  }

  async function tick() {
    if (active || !plan || !connected()) return;
    const modules = [...batches.keys()].filter(key => !batches.get(key)?.reason);
    const module = modules.find(key => key !== last) ?? modules[0];
    if (!module) return;
    const batch = batches.get(module)!;
    last = active = module;
    const current = () => batches.get(module) === batch && !batch.reason && connected();
    let delay = 15_000;
    const retry = batch.retry;
    let target: Pick<Candidate, "id" | "version"> | undefined;
    let stage: LocalFailure = "read_failed";
    try {
      const lead = await transaction(owner, async db => (await db.query<Candidate>(
        "select * from app.lead_for_analysis($1,$2,$3,$4)", [module, batch.digest, batch.skipped, retry?.id ?? null])).rows[0]);
      if (!current()) return;
      if (retry && (!lead || lead.id !== retry.id || lead.version !== retry.version)) {
        batch.retry = undefined;
        batch.skipped.push(retry.id);
        return;
      }
      if (!lead) return;
      stage = "analysis_failed";
      const evidence = minimizedEvidence(lead, batch.skills);
      delay = 5_000;
      if (!evidence) {
        batch.retry = undefined;
        batch.skipped.push(lead.id);
        return;
      }
      target = { id: lead.id, version: lead.version };
      batch.attempted++;
      const raw = await plan.generate(workspace, analysisInstructions, evidence, "lead_analysis");
      if (!current()) return;
      batch.retry = undefined;
      const result = validateAnalysis(raw, evidence);
      if (!result) {
        batch.skipped.push(lead.id);
        return;
      }
      stage = "save_failed";
      const saved = await transaction(owner, async db => {
        if (!current()) return false;
        const { rows } = await db.query<{ saved: boolean }>("select app.save_lead_analysis($1,$2,$3,$4) as saved",
          [module, lead.id, lead.version, JSON.stringify({ ...result, skills_digest: batch.digest })]);
        if (!current()) throw new Error("Analysis stopped before commit.");
        return rows[0].saved;
      });
      if (saved) batch.completed++;
      else batch.skipped.push(lead.id);
    } catch (error) {
      const code = error instanceof HttpError ? error.code : "";
      if (batches.get(module) !== batch || batch.reason) return;
      if (code === "chatgpt_usage_limit") stopAll("usage_limit");
      else if (code === "chatgpt_generation_pending") batch.attempted--;
      else if (code === "chatgpt_disconnected") stopAll("disconnected");
      else if (error instanceof InferenceError && error.retryable && stage === "analysis_failed"
          && target && !retry && batch.attempted < batch.limit) {
        // Re-read this version through the eligibility query. Retain no excerpt.
        batch.retry = { ...target, failure: error.category };
        delay = 10_000;
      } else stop(module, "unavailable", error instanceof InferenceError ? error.category : stage);
    } finally {
      active = undefined;
      if (batches.get(module) === batch) {
        if (batch.attempted >= batch.limit) stop(module, "request_cap");
        if (batch.skipped.length >= 50) stop(module, "review_needed");
      }
      schedule(delay);
    }
  }

  function start(module: LeadModule, body: unknown) {
    const options = analysisConsent.safeParse(body);
    if (!options.success) throw new HttpError(422, "invalid_analysis_settings", "Confirm sharing, check the limit and use distinct skill labels.");
    if (restoreHold || !plan || !connected()) throw new HttpError(409, "chatgpt_disconnected", "Connect ChatGPT before starting analysis.");
    const current = batches.get(module);
    if (current && !current.reason) throw new HttpError(409, "analysis_active", "Stop the current analysis first.");
    const { limit, skills } = options.data;
    const digest = createHash("sha256").update(JSON.stringify([...skills].sort())).digest("hex");
    batches.set(module, { limit, skills, digest, attempted: 0, completed: 0, skipped: [] });
    schedule(100);
  }
  return { status, start, stop, stopAll };
}

export function mountLeadAnalysis(router: Router, analysis: ReturnType<typeof createLeadAnalysis>) {
  function moduleOf(value: string) {
    const parsed = leadModules.safeParse(value);
    if (!parsed.success) throw new HttpError(404, "unknown_module", "Unknown opportunity module.");
    return parsed.data;
  }
  // A changed account must never inherit another connection's consent.
  router.post("/chatgpt/connect", (_request, _response, next) => { analysis.stopAll("disconnected"); next(); });
  router.delete("/chatgpt/connection", (_request, _response, next) => { analysis.stopAll("disconnected"); next(); });
  router.get("/lead-ai/:module", (req, res) => { res.json(analysis.status(moduleOf(req.params.module))); });
  router.post("/lead-ai/:module", (req, res) => {
    const module = moduleOf(req.params.module);
    analysis.start(module, req.body);
    res.json(analysis.status(module));
  });
  router.delete("/lead-ai/:module", (req, res) => {
    const module = moduleOf(req.params.module);
    analysis.stop(module);
    res.json(analysis.status(module));
  });
}
