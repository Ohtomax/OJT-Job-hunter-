import type { Router } from "express";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { ChatgptPlan } from "../../integrations/chatgpt-plan.js";
import { InferenceError } from "../../integrations/chatgpt-response.js";
import { safeText } from "./search-session.js";
import { searchWeb, UnverifiedSearch } from "./web-search.js";
import { assessmentInput, assessmentResult, chooseRoles, fitInstructions, planInput, planningInstructions,
  publicCriteria, type SearchOutcome } from "./discovery-policy.js";
import type { discoveryStore } from "./discovery-store.js";
import type { Session } from "./job-ai-router.js";

const request = z.strictObject({
  cv: z.uuid(), rule: z.uuid(), version: z.int().positive(), sharing: z.literal(true),
  evidence: z.array(z.string().min(3).max(340).refine(safeText)).min(1).max(30)
    .refine(items => new Set(items).size === items.length),
  hours: z.int().min(1).max(24), analyses: z.int().min(1).max(50),
  web: z.boolean(), include_targets: z.boolean(), prepare_letters: z.literal(true).optional(),
}).refine(input => input.web || !input.include_targets);
type Run = z.infer<typeof request>;
type Outcome = SearchOutcome & { at: string; partial: boolean; employers: number;
  issue?: UnverifiedSearch["issue"] | "empty_search_text" };
type Store = ReturnType<typeof discoveryStore>;
type Provider = Pick<ChatgptPlan, "connected" | "generate" | "search">;
type Step = "planning" | "searching" | "assessing" | "checking";
const hour = 3_600_000;
const inactive = () => new HttpError(409, "search_changed", "Session stopped or expired.");
const busy = () => new HttpError(409, "search_busy", "An agent session is already in progress.");

// Only timers and explicit transient consent live in this process. No persisted job can start an AI request.
export function createDiscoveryAgent(owner: string, provider: Provider | undefined, store: Store, restoreHold: boolean) {
  let run: Run | undefined, timer: NodeJS.Timeout | undefined, active: Step | undefined;
  let state = "ready", until = 0, due = 0, planned = 0, searched = 0, analyzed = 0, limit = 0, hours = 0;
  let history: Outcome[] = [], skipped: string[] = [], roles: string[] | undefined;
  let failure: { operation: Step; message: string } | undefined;
  let generation = 0;
  const available = () => !restoreHold && provider?.connected(owner);
  function stop(reason = "stopped") {
    clearTimeout(timer);
    timer = undefined;
    generation++;
    run = roles = undefined;
    state = reason;
  }
  function status() {
    if (run && !available()) stop("disconnected");
    if (run && Date.now() >= until) stop("complete");
    return { state: restoreHold ? "restore_hold" : !provider ? "disabled" : !available() ? "disconnected"
      : state === "disconnected" ? "ready" : state, active, planned, searched, analyzed, skipped: skipped.length,
      history, limit, hours, failure, until: run ? new Date(until) : null, web: run?.web, prepare_letters: !!run?.prepare_letters,
      next: run?.web && due < until && !roles && !active ? new Date(due) : null };
  }
  function schedule(delay: number) {
    if (active || !run || timer) return;
    timer = setTimeout(() => { timer = undefined; void tick(); }, Math.min(delay, Math.max(0,until-Date.now())));
    timer.unref();
  }
  async function tick() {
    if (!provider || active || status().state !== "running" || !run) return;
    const input = run;
    const valid = () => run === input && Date.now() < until && !!available();
    active = "checking";
    let delay = 5000;
    let charge: "plan" | "web" | "assessment" | undefined;
    try {
      if (input.web && Date.now() >= due && searched < hours) {
        if (!roles) {
          active = "planning";
          const preferences = await store.validate(input);
          if (!valid()) return;
          const context = planInput(input.evidence,history,preferences.titles);
          charge = "plan";
          planned++;
          const raw = await provider.generate(owner,planningInstructions,context);
          if (valid()) roles = chooseRoles(raw,context);
          return;
        }
        active = "searching";
        const titles = roles;
        const { targets } = await store.validate(input,true);
        if (!valid()) return;
        charge = "web";
        searched++;
        const result = await searchWeb(provider,owner,publicCriteria(titles),targets).catch(error => {
          // An unusable public search consumes this round. Never suppress a provider or consent failure.
          if (error instanceof UnverifiedSearch) return { issue: error.issue, hits: [], partial: true } as const;
          if (error instanceof InferenceError && error.category === "invalid_response" && error.detail === "empty") {
            return { issue: "empty_search_text", hits: [], partial: true } as const;
          }
          throw error;
        });
        if (!valid()) return;
        const added = "issue" in result ? 0 : await store.saveHits(input,targets,result.hits,valid);
        if (!valid()) return;
        const at = Date.now();
        history.push({ titles, found: result.hits.length, added, at: new Date(at).toISOString(), partial: result.partial,
          employers: targets.length, ...("issue" in result && { issue: result.issue }) });
        due = at + hour;
        roles = undefined;
        return;
      }
      if (analyzed >= limit || skipped.length >= 50) {
        if (!input.web || due >= until) stop("complete");
        else { await store.validate(input); delay = 30_000; }
        return;
      }
      const job = await store.next(input,skipped);
      if (!valid()) return;
      if (!job) { delay = 15_000; return; }
      const context = assessmentInput(job,input.evidence);
      if (!context) { skipped.push(job.id); return; }
      active = "assessing";
      if (job.previous && input.prepare_letters) {
        // Reuse the same match, decision digest and selected evidence without another provider call.
        await store.prepareExisting(input,job,valid);
        analyzed++;
        return;
      }
      charge = "assessment";
      analyzed++;
      const raw = await provider.generate(owner,fitInstructions,context);
      if (valid()) await store.saveResult(input,job,assessmentResult(raw,context),valid);
    } catch (error) {
      if (!valid()) return;
      if (error instanceof HttpError && error.code === "chatgpt_generation_pending") {
        // The shared provider admitted no call. Keep the same planned query.
        if (charge === "plan") planned--;
        if (charge === "web") searched--;
        if (charge === "assessment") analyzed--;
        delay = 15_000;
      } else {
        failure = { operation: active, message: error instanceof InferenceError ? error.runMessage
          : error instanceof HttpError ? error.message : "Local discovery check failed. Review workspace health." };
        stop("failed");
      }
    } finally {
      active = undefined;
      if (run === input && !valid()) stop(available() ? "complete" : "disconnected");
      schedule(delay);
    }
  }
  async function start(body: unknown) {
    const parsed = request.safeParse(body);
    if (!parsed.success) throw new HttpError(422,"invalid_discovery","Check the rule, selected evidence, consent and limits.");
    if (run || active) throw busy();
    if (!available()) throw new HttpError(409,"discovery_unavailable","Connect ChatGPT in an active workspace first.");
    const version = generation;
    await store.validate(parsed.data);
    if (generation !== version || !available()) throw inactive();
    if (run || active) throw busy();
    generation++;
    run = parsed.data;
    due = Date.now();
    hours = run.hours;
    until = due + hours * hour;
    limit = run.analyses;
    planned = searched = analyzed = 0;
    history = [];
    skipped = [];
    failure = undefined;
    state = "running";
    schedule(100);
    return status();
  }
  return { status, start, stop, tick, recent: store.recent,
    letters: (id?: string) => restoreHold ? [] : store.letters(id) };
}

export function mountDiscoveryAgent(router: Router, agent: ReturnType<typeof createDiscoveryAgent>, legacy: Session) {
  let starting = false;
  // Serialize starts across the discovery-only and draft-producing workflows.
  router.post(["/job-ai", "/discovery/job-analysis"], (req,res,next) => {
    if (starting || (req.path === "/job-ai" ? agent.status().state === "running"
      : ["running","paused"].includes(legacy.status()))) throw busy();
    starting = true;
    res.once("finish", () => { starting = false; });
    res.once("close", () => { starting = false; });
    next();
  });
  router.post("/chatgpt/connect", (_req,_res,next) => { agent.stop("disconnected"); next(); });
  router.delete("/chatgpt/connection", (_req,_res,next) => { agent.stop("disconnected"); next(); });
  router.get("/discovery/job-letters", async (_req,res) => { res.json({ items: await agent.letters() }); });
  router.get("/discovery/job-letters/:id", async (req,res) => {
    const id = z.uuid().safeParse(req.params.id);
    const [item] = id.success ? await agent.letters(id.data) : [];
    if (!item) throw new HttpError(404,"letter_unavailable","This job or its supporting evidence is no longer current.");
    res.json(item);
  });
  router.get("/discovery/job-analysis", async (_req,res) => {
    const leads = await agent.recent();
    res.json({ ...agent.status(), leads });
  });
  router.post("/discovery/job-analysis", async (req,res) => { res.json(await agent.start(req.body)); });
  router.delete("/discovery/job-analysis", (_req,res) => { agent.stop(); res.json(agent.status()); });
}
