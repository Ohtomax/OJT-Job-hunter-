import type { Router } from "express";
import pg from "pg";
import { InferenceError } from "../../integrations/chatgpt-response.js";
import { deadline } from "./auto-apply.js";
import { HttpError } from "../../http/errors.js";
import type { createSearchSession, SearchRun } from "./search-session.js";

export type Session = ReturnType<typeof createSearchSession>;
export type Operation = "search" | "analyze";
export type Handler = {
  bind: (run: SearchRun) => Promise<void>;
  search: (run: SearchRun, valid: () => boolean) => Promise<void>;
  analyze: (run: SearchRun, valid: () => boolean, charge: () => void) => Promise<boolean>;
  release?: () => Promise<void>;
  deliveries?: () => Promise<{ pending: number; submitted: number; uncertain: number; held: number } | undefined>;
  results: () => unknown;
  recent: () => Promise<unknown[]>;
};

export function jobController(session: Session, handler: Handler) {
  let next = 0, searched = 0, analyzed = 0, limit = 0, searchLimit = 0, selectedAlerts = 0;
  let active: Operation | undefined;
  let timer: NodeJS.Timeout | undefined;
  let failure: { failure: string; failed_operation: Operation; failure_message?: string } | undefined;
  let closing: Promise<void> | undefined;
  session.onStop(() => { closing = handler.release?.(); });
  const status = () => {
    const state = session.status();
    return { state, searched, analyzed, searchLimit, limit, ...failure, active, selectedAlerts,
      next: state === "running" && searched < searchLimit && active !== "search" ? new Date(next) : null,
      results: handler.results() };
  };
  function stop(reason = "stopped") {
    clearTimeout(timer);
    timer = undefined;
    session.stop(reason);
    return closing;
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
    const operation = !run.auto_apply && searched < searchLimit && Date.now() >= next ? "search" : "analyze";
    active = operation;
    let delay = 5_000;
    let charged = false;
    try {
      if (run.auto_apply && Date.now() >= deadline(run)) { await stop("complete"); return; }
      const { snapshot } = await session.validate(run.rule.id, run.rule.version, run.cv, run.targets);
      if (run.auto_apply && (!snapshot.live || !snapshot.licensed || snapshot.mailbox !== run.mailbox)) {
        throw new HttpError(409, "search_changed", "Application channel unavailable.");
      }
      if (!valid()) return;
      if (operation === "search") {
        searched++;
        charged = true;
        await handler.search(run, valid);
        if (valid()) next = Date.now() + 3_600_000;
      } else {
        if (run.auto_apply && analyzed >= limit) {
          if (!(await handler.deliveries?.())?.pending && valid()) await stop("analysis_limit");
          return;
        }
        const more = await handler.analyze(run, valid, () => {
          if (charged || analyzed >= limit || !valid()) throw new Error("Inactive analysis");
          charged = true;
          analyzed++;
        });
        if (!valid()) return;
        if (run.auto_apply) {
          if (!more) delay = 15_000;
        } else if (analyzed >= limit) stop("analysis_limit");
        else if (!more && searched >= searchLimit) stop("complete");
        else if (!more) delay = 15_000;
      }
    } catch (error) {
      if (!valid()) return;
      const code = error instanceof HttpError ? error.code : "";
      if (code === "chatgpt_generation_pending") {
        if (charged) operation === "search" ? searched-- : analyzed--;
      } else if (code === "discovery_paused" && !run.auto_apply) {
        session.pause({ paused: true });
      } else {
        const known = ["chatgpt_usage_limit", "chatgpt_disconnected", "search_changed", "missing_citations",
          "search_unavailable", "evidence_changed", "local_database"].includes(code);
        failure = error instanceof InferenceError
          ? { failed_operation: operation, failure: "chatgpt_" + error.category, failure_message: error.runMessage }
          : { failed_operation: operation, failure: known ? code
            : error instanceof pg.DatabaseError ? "local_database" : "unexpected_failure" };
        stop("failed");
      }
    } finally {
      active = undefined;
      schedule(delay);
    }
  }
  async function start(body: unknown) {
    if (active) throw new HttpError(409, "search_busy", "Wait for the previous request to finish.");
    await closing;
    const run = await session.start(body, async pending => {
      const generation = session.generation();
      await handler.bind(pending);
      if (session.generation() !== generation || session.status() === "disconnected") {
        await handler.release?.();
        throw new HttpError(409, "search_changed", "Search stopped.");
      }
    });
    next = Date.now();
    searched = analyzed = 0;
    limit = run.analyses;
    searchLimit = run.auto_apply ? 0 : run.searches;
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
  router.post("/chatgpt/connect", async (_req, _res, next) => { await controller.stop("disconnected"); next(); });
  router.delete("/chatgpt/connection", async (_req, _res, next) => { await controller.stop("disconnected"); next(); });
  router.get("/job-ai/options", async (_req, res) => {
    const { mailbox: _mailbox, ...options } = await session.options([]);
    res.json(options);
  });
  router.get("/job-ai/recent", async (_req, res) => { res.json({ items: await handler.recent() }); });
  router.post("/job-ai/preview", async (req, res) => { res.json(await session.preview(req.body)); });
  router.get("/job-ai", async (_req, res) => { res.json({ ...controller.status(), deliveries: await handler.deliveries?.() }); });
  router.post("/job-ai", async (req, res) => { res.json(await controller.start(req.body)); });
  router.patch("/job-ai", (req, res) => { res.json(controller.pause(req.body)); });
  router.delete("/job-ai", async (_req, res) => { await controller.stop(); res.json(controller.status()); });
}
