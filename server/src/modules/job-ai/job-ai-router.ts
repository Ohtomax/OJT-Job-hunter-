import type { Router } from "express";
import { HttpError } from "../../http/errors.js";
import type { createSearchSession, SearchRun } from "./search-session.js";

export type Session = ReturnType<typeof createSearchSession>;
export type Operation = "search" | "analyze";
export type Handler = {
  bind: (run: SearchRun) => Promise<void>;
  search: (run: SearchRun, valid: () => boolean) => Promise<void>;
  analyze: (run: SearchRun, valid: () => boolean, charge: () => void) => Promise<boolean>;
  results: () => unknown;
  recent: () => Promise<unknown[]>;
};

export function jobController(session: Session, handler: Handler) {
  let next = 0, searched = 0, analyzed = 0, limit = 0, searchLimit = 0, selectedAlerts = 0;
  let active: Operation | undefined;
  let timer: NodeJS.Timeout | undefined;
  let failure: string | undefined;
  const status = () => {
    const state = session.status();
    return { state, searched, analyzed, searchLimit, limit, failure, active, selectedAlerts,
      next: state === "running" && searched < searchLimit && active !== "search" ? new Date(next) : null,
      results: handler.results() };
  };
  function stop(reason = "stopped") {
    clearTimeout(timer);
    timer = undefined;
    session.stop(reason);
  }
  function schedule(delay: number) {
    if (timer || active || !session.active()) return;
    timer = setTimeout(() => { timer = undefined; void tick(); }, delay);
    timer.unref();
  }
  async function tick() {
    const run = session.active();
    const generation = session.generation();
    if (!run || active) return;
    const valid = () => session.active() === run && generation === session.generation();
    const operation = searched < searchLimit && Date.now() >= next ? "search" : "analyze";
    active = operation;
    let delay = 5_000;
    let charged = false;
    try {
      await session.validate(run.rule.id, run.rule.version, run.cv, run.targets);
      if (!valid()) return;
      if (operation === "search") {
        searched++;
        charged = true;
        await handler.search(run, valid);
        if (valid()) next = Date.now() + 3_600_000;
      } else {
        const more = await handler.analyze(run, valid, () => {
          if (charged || analyzed >= limit || !valid()) throw new Error("Inactive analysis");
          charged = true;
          analyzed++;
        });
        if (!valid()) return;
        if (analyzed >= limit) stop("analysis_limit");
        else if (!more && searched >= searchLimit) stop("complete");
        else if (!more) delay = 15_000;
      }
    } catch (error) {
      if (!valid()) return;
      const code = error instanceof HttpError ? error.code : "";
      if (code === "chatgpt_generation_pending") {
        if (charged) operation === "search" ? searched-- : analyzed--;
      } else if (code === "discovery_paused") {
        session.pause({ paused: true });
      } else {
        failure = ["chatgpt_usage_limit", "chatgpt_disconnected", "search_changed", "missing_citations",
          "search_unavailable", "evidence_changed"].includes(code) ? code : "provider_unavailable";
        stop("failed");
      }
    } finally {
      active = undefined;
      schedule(delay);
    }
  }
  async function start(body: unknown) {
    if (active) throw new HttpError(409, "search_busy", "Wait for the previous request to finish.");
    const run = await session.start(body, handler.bind);
    next = Date.now();
    searched = analyzed = 0;
    limit = run.analyses;
    searchLimit = run.searches;
    selectedAlerts = run.targets.length;
    failure = undefined;
    schedule(100);
    return status();
  }
  function pause(body: unknown) {
    session.pause(body);
    clearTimeout(timer);
    timer = undefined;
    schedule(100);
    return status();
  }
  return { status, start, stop, pause, tick };
}

export function mountJobAi(router: Router, session: Session, handler: Handler) {
  const controller = jobController(session, handler);
  router.post("/chatgpt/connect", (_req, _res, next) => { controller.stop("disconnected"); next(); });
  router.delete("/chatgpt/connection", (_req, _res, next) => { controller.stop("disconnected"); next(); });
  router.get("/job-ai/options", async (_req, res) => { res.json(await session.options([])); });
  router.get("/job-ai/recent", async (_req, res) => { res.json({ items: await handler.recent() }); });
  router.post("/job-ai/preview", async (req, res) => { res.json(await session.preview(req.body)); });
  router.get("/job-ai", (_req, res) => { res.json(controller.status()); });
  router.post("/job-ai", async (req, res) => { res.json(await controller.start(req.body)); });
  router.patch("/job-ai", (req, res) => { res.json(controller.pause(req.body)); });
  router.delete("/job-ai", (_req, res) => { controller.stop(); res.json(controller.status()); });
}
