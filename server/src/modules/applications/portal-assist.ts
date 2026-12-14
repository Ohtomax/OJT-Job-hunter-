import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { availablePortalAnswer, portalFixture } from "@ojt-job-hunter/domain";
import type { Router } from "express";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { reserveBrowserSlot } from "../../integrations/browser-slot.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { applicationId } from "./review-router.js";

const workerEntry = fileURLToPath(new URL("../../../../worker/dist/portal-assist-entry.js", import.meta.url));
const sessionDuration = 600_000;
const commandSchema = z.strictObject({ expected_version: z.int().positive(), draft_id: z.uuid() });
const processReason = z.enum(["form_changed", "autosave_unverified", "upload_required", "declaration_required",
  "login_required", "unknown_field", "display_unavailable"]);
type Phase = "opening" | "handoff" | "stopped";
type Session = { id: string; owner: string; application: string; expiresAt: number; phase: Phase;
  reason: string | null; stop: (reason: string) => Promise<void> };
type Command = z.infer<typeof commandSchema>;

const missingSession = () => new HttpError(404, "portal_session_not_found", "This portal review session has closed.");
const unavailable = (code: string, message: string) => new HttpError(409, code, message);

async function portalDraft(db: PoolClient, owner: string, id: string) {
  const { rows: [item] } = await db.query<{
      version: string; current_draft_id: string | null; workflow: string; source_version: string | null; fixture_eligible: boolean;
      portal_answers: { question: string; answer: string | null }[] | null;
    }>(`select a.version,a.current_draft_id,a.workflow,s.version||':'||p.version as source_version,d.portal_answers,
      coalesce(s.adapter_id=$3 and s.platform='fixture' and s.application_method='external_portal'
        and coalesce(s.portal_url,s.listing_url)=$4 and s.availability='open'
        and (s.expires_at is null or s.expires_at>now())
        and p.simulated and p.enabled and p.method='browser' and p.reviewed_at<=now()
        and (p.expires_at is null or p.expires_at>now()),false) as fixture_eligible
      from app.applications a left join app.listing_sources s on s.user_id=a.user_id and s.id=a.selected_source_id
      left join app.drafts d on d.user_id=a.user_id and d.application_id=a.id and d.id=a.current_draft_id and d.source_id=s.id
      left join app.discovery_sources p on p.user_id=s.user_id and p.adapter_id=s.adapter_id and p.module='jobs'
      where a.user_id=$1 and a.id=$2`, [owner, id, portalFixture.adapter, portalFixture.url]);
  return item;
}

export async function readPortalAssistPreview(db: PoolClient, owner: string, id: string) {
  const item = await portalDraft(db, owner, id);
  if (item?.workflow !== "portal_ready" || !item.fixture_eligible) return null;
  return { url: portalFixture.url, form_version: portalFixture.formVersion, question: portalFixture.question,
    answer: availablePortalAnswer(item.portal_answers ?? []) ?? null, options: portalFixture.options };
}

async function reviewDraft(pool: Pick<Pool, "connect">, identity: CandidateIdentity, id: string, command: Command) {
  const run = createCandidateTransaction(pool);
  return await run(identity, async db => {
    const item = await portalDraft(db, identity.userId, id);
    if (!item) throw new HttpError(404, "application_not_found", "This application could not be found.");
    if (item.version !== String(command.expected_version) || item.current_draft_id !== command.draft_id) {
      throw unavailable("version_conflict", "This draft changed. Reload the application before using assistance.");
    }
    if (item.workflow !== "portal_ready" || !item.fixture_eligible) {
      throw unavailable("portal_unsupported", "Assistance is unavailable for this portal. Use the copy tools.");
    }
    const answer = availablePortalAnswer(item.portal_answers ?? []);
    if (!answer) throw unavailable("portal_answer_unavailable", "Review the supported answer or use the copy tools.");
    return { answer, sourceVersion: item.source_version };
  });
}

export function createPortalAssist(pool: Pick<Pool, "connect">, { restoreHold = false, executable }: {
  restoreHold?: boolean; executable?: string;
} = {}) {
  let active: Session | undefined;
  const stopped = new Map<string, Session>();
  let opening = false;
  let shuttingDown = false;

  function owned(owner: string, application: string, id: string) {
    const session = active?.id === id ? active : stopped.get(id);
    if (!session || session.owner !== owner || session.application !== application || session.expiresAt <= Date.now()) throw missingSession();
    return session;
  }

  return {
    isActive: () => active?.phase === "opening" || active?.phase === "handoff",
    async start(identity: CandidateIdentity, application: string, command: Command) {
      if (restoreHold || shuttingDown) throw unavailable("portal_assistance_paused", "Portal assistance is paused.");
      if (active || opening) throw unavailable("browser_busy", "The local browser is busy. Try again or use the copy tools.");
      opening = true;
      try {
        const pinned = await reviewDraft(pool, identity, application, command);
        const slot = await reserveBrowserSlot(pool);
        if (!slot) throw unavailable("browser_busy", "The local browser is busy. Try again or use the copy tools.");
        if (shuttingDown) {
          await slot.close();
          throw unavailable("portal_assistance_paused", "Portal assistance is paused.");
        }
        const id = randomUUID();
        let child;
        try {
          child = fork(workerEntry, [], {
            execArgv: [], env: { TMPDIR: tmpdir(), ...(executable && { OJT_DISCOVERY_BROWSER_PATH: executable }) },
            stdio: ["ignore", "ignore", "ignore", "ipc"],
          });
        } catch {
          await slot.close();
          throw new HttpError(503, "portal_browser_unavailable", "The local browser could not start. Use the copy tools.");
        }
        let closeResolve: () => void = () => {};
        const closed = new Promise<void>(resolve => { closeResolve = resolve; });
        const expiresAt = Date.now() + sessionDuration;
        let stopping = false;
        let forceClose: NodeJS.Timeout | undefined;
        const session: Session = {
          id, owner: identity.userId, application, expiresAt, phase: "opening", reason: null,
          stop(reason) {
            session.reason ??= reason;
            if (!stopping) {
              stopping = true;
              child.kill("SIGTERM");
              forceClose = setTimeout(() => child.kill("SIGKILL"), 15_000);
              forceClose.unref();
            }
            return closed;
          },
        };
        active = session;
        const onLost = () => void session.stop("database_unavailable");
        slot.signal.addEventListener("abort", onLost, { once: true });
        if (slot.signal.aborted) onLost();
        const ttl = setTimeout(() => void session.stop("expired"), sessionDuration);
        const launchTimeout = setTimeout(() => void session.stop("display_unavailable"), 25_000);
        const retain = () => {
          stopped.set(id, session);
          if (stopped.size > 10) stopped.delete(stopped.keys().next().value!);
          setTimeout(() => stopped.delete(id), Math.max(0, expiresAt - Date.now())).unref();
        };
        async function checkPinned() {
          const current = await reviewDraft(pool, identity, application, command);
          if (current.sourceVersion !== pinned.sourceVersion || current.answer !== pinned.answer) throw new Error("The portal draft changed.");
        }
        let checking = false;
        let prepared = false;
        const watch = setInterval(() => {
          if (session.phase !== "handoff" || stopping || checking) return;
          checking = true;
          void checkPinned().catch(() => session.stop("draft_changed")).finally(() => { checking = false; });
        }, 2_000);
        child.on("error", () => { session.reason ??= "display_unavailable"; });
        child.on("message", message => {
          if (stopping) return;
          if (message === "prepared" && !prepared) {
            prepared = true;
            void checkPinned().then(() => {
              if (!stopping && child.connected) child.send(pinned.answer, error => {
                if (error) void session.stop("display_unavailable");
              });
            }).catch(() => session.stop("draft_changed"));
          } else if (message === "handoff" && prepared) {
            clearTimeout(launchTimeout);
            session.phase = "handoff";
          } else {
            const reason = processReason.safeParse(message);
            if (reason.success) void session.stop(reason.data);
          }
        });
        child.once("close", () => {
          clearTimeout(forceClose);
          stopping = true;
          clearTimeout(ttl);
          clearTimeout(launchTimeout);
          clearInterval(watch);
          slot.signal.removeEventListener("abort", onLost);
          session.phase = "stopped";
          session.reason ??= "window_closed";
          void slot.close().finally(() => {
            active = undefined;
            if (expiresAt > Date.now()) retain();
            closeResolve();
          });
        });
        return { session_id: id, expires_at: new Date(expiresAt) };
      } finally {
        opening = false;
      }
    },
    read(owner: string, application: string, id: string) {
      const { phase, reason, expiresAt } = owned(owner, application, id);
      return { phase, reason, expires_at: new Date(expiresAt) };
    },
    async cancel(owner: string, application: string, id: string) {
      await owned(owner, application, id).stop("cancelled");
      stopped.delete(id);
    },
    async shutdown() {
      shuttingDown = true;
      await active?.stop("shutdown");
    },
  };
}

export function mountPortalAssist(router: Router, portal: ReturnType<typeof createPortalAssist>) {
  const parent = "/applications/:id/portal-assist";
  router.post(parent, async (request, response) => {
    const parsed = commandSchema.safeParse(request.body);
    if (!parsed.success) throw new HttpError(422, "invalid_portal_assistance", "Select the current draft and try again.");
    response.status(202).json(await portal.start(response.locals.candidate, applicationId(request.params.id), parsed.data));
  });
  router.get(`${parent}/:sessionId`, (request, response) => {
    const { id, sessionId } = request.params;
    response.json(portal.read(response.locals.candidate.userId, applicationId(id), sessionId));
  });
  router.delete(`${parent}/:sessionId`, async (request, response) => {
    const { id, sessionId } = request.params;
    await portal.cancel(response.locals.candidate.userId, applicationId(id), sessionId);
    response.sendStatus(204);
  });
}
