import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { directJobLink, jobSearchPages, facebookGroupRoot, jobAlertChannels } from "../../integrations/source-catalog.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { listBoardPostings, listJobChannels, listJobPreviews, listRuns, listSources, readAutomation, readSource, sourceProjection, type Settings } from "./discovery-repository.js";

const idSchema = z.uuid();
const queryFields = {
  cursor: z.string().max(512).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(50),
};
const sourcesQuery = z.strictObject({ ...queryFields, module: z.enum(["jobs", "freelancer", "facebook"]).optional() });
const runsQuery = z.strictObject(queryFields);
const version = z.int().min(1);
const settingsPatch = z.strictObject({
  expected_version: version,
  browser_mode: z.enum(["background", "visible"]).optional(),
  discovery_paused: z.boolean().optional(),
}).refine(body => body.browser_mode !== undefined || body.discovery_paused !== undefined);
const sourcePatch = z.strictObject({
  expected_version: version,
  enabled: z.boolean().optional(),
  authorized: z.literal(true).optional(),
  interval_minutes: z.int().min(60).max(1440).optional(),
}).refine(body => body.enabled !== undefined || body.interval_minutes !== undefined);

const notFound = () => new HttpError(404, "discovery_not_found", "This discovery record could not be found.");
const unavailable = () => new HttpError(409, "discovery_unavailable", "This discovery action is unavailable.");
const conflict = () => new HttpError(409, "version_conflict", "Settings changed. Reload them and try again.");

function parseInput<T>(schema: z.ZodType<T>, input: unknown): T {
  const result = schema.safeParse(input);
  if (!result.success) throw new HttpError(422, "invalid_discovery_input", "Check the discovery settings and try again.");
  return result.data;
}

function readId(raw: unknown) {
  const id = idSchema.safeParse(raw);
  if (!id.success) throw notFound();
  return id.data;
}

function readCursor(value: string | undefined, scope: string): string | undefined {
  if (value === undefined) return undefined;
  try {
    const raw = Buffer.from(value, "base64url");
    if (raw.toString("base64url") === value) {
      const [savedScope, id, extra] = raw.toString("utf8").split("\n");
      if (!extra && savedScope === scope && idSchema.safeParse(id).success) return id;
    }
  } catch {
    // Return the same validation response for every unusable cursor.
  }
  throw new HttpError(400, "invalid_cursor", "This cursor does not match the current discovery list.");
}

function page<T extends { id: string }>(rows: T[], limit: number, scope: string) {
  const items = rows.slice(0, limit);
  return { items, next_cursor: rows.length > limit
    ? Buffer.from(`${scope}\n${items[items.length - 1].id}`).toString("base64url") : null };
}

export function mountDiscovery(router: Router, pool: Pick<Pool, "connect">, restoreHold: boolean, assistedBrowserActive: () => boolean,
  mailAlerts = false, onPause?: () => void) {
  const transaction = createCandidateTransaction(pool);
  router.get("/discovery/job-alerts", async (_request, response) => {
    const configured = mailAlerts && !restoreHold;
    const channels = await transaction(response.locals.candidate, db => listJobChannels(db,
      [...jobAlertChannels, ...jobSearchPages].map(channel => channel.id)));
    const active = configured ? channels.filter(row => row.method === "alert" && row.enabled &&
      !row.policy_unavailable && !row.discovery_paused && jobAlertChannels.some(item => item.id === row.adapter_id))
      .map(row => row.adapter_id) : [];
    const rules = jobAlertChannels.map(({ id, name, sender }) => ({ id, name, sender }));
    response.json({ configured, active, rules, sources: channels.map(row => sourceProjection(row, restoreHold)) });
  });
  async function status(db: Parameters<typeof readAutomation>[0]) {
    return { ...await readAutomation(db, restoreHold), assisted_browser_active: assistedBrowserActive() };
  }
  router.post("/discovery/facebook-groups", async (request, response) => {
    if (restoreHold) throw unavailable();
    const { url } = parseInput(z.strictObject({ url: z.string().trim().max(160), authorized: z.literal(true) }), request.body);
    const root = facebookGroupRoot(url);
    if (!root) throw new HttpError(422, "invalid_group_url", "Enter a Facebook group homepage without tracking parameters.");
    const result = await transaction(response.locals.candidate, async db =>
      (await db.query<{ id: string | null }>("select app.add_facebook_group($1) as id", [root])).rows[0]);
    if (!result.id) throw unavailable();
    response.json(result);
  });
  router.get("/automation", async (_request, response) => {
    response.json(await transaction(response.locals.candidate, status));
  });
  router.patch("/automation", async (request, response) => {
    const input = parseInput(settingsPatch, request.body);
    const body = await transaction(response.locals.candidate, async db => {
      const result = (await db.query<Settings & { user_id: string | null }>(
        "select user_id,version,browser_mode,discovery_paused from app.update_automation_settings($1,$2,$3)",
        [input.expected_version, input.browser_mode ?? null, input.discovery_paused ?? null])).rows[0];
      if (!result?.user_id) throw conflict();
      return status(db);
    });
    if (input.discovery_paused === true) onPause?.();
    response.json(body);
  });
  for (const action of ["show", "stop"] as const) {
    const command = action === "show" ? "app.request_discovery_focus" : "app.request_discovery_stop";
    router.post(`/automation/runs/:id/${action}`, async (request, response) => {
      const id = readId(request.params.id);
      if (action === "show" && restoreHold) throw unavailable();
      const result = await transaction(response.locals.candidate, async db =>
        (await db.query<{ outcome: string }>(`select ${command}($1) as outcome`, [id])).rows[0].outcome);
      if (result === "missing") throw notFound();
      if (result === "conflict") throw unavailable();
      response.status(result === "cancelled" ? 200 : 202).json({ id, status: result });
    });
  }
  router.get("/discovery/sources", async (request, response) => {
    const identity = response.locals.candidate as CandidateIdentity;
    const input = parseInput(sourcesQuery, request.query);
    const scope = `${identity.userId}:sources:${input.module ?? "all"}`;
    const result = await transaction(identity, async db => {
      const rows = await listSources(db, { module: input.module, limit: input.limit + 1, anchor: readCursor(input.cursor, scope) });
      const autoSendRules = (await db.query<{ name: string }>(
        "select name from app.rules where enabled and mode='auto_send' order by name,id limit 50")).rows;
      return { ...page(rows.map(row => sourceProjection(row, restoreHold)), input.limit, scope),
        auto_send_rules: autoSendRules.map(row => row.name) };
    });
    response.json(result);
  });
  router.patch("/discovery/sources/:id", async (request, response) => {
    const id = readId(request.params.id);
    const input = parseInput(sourcePatch, request.body);
    const saved = await transaction(response.locals.candidate, async db => {
      const current = await readSource(db, id);
      if (!current) throw notFound();
      if (input.enabled && !mailAlerts && current.module === "jobs" && current.method === "alert" && !current.simulated) {
        throw new HttpError(409, "job_alerts_disabled", "Enable local job notifications in the launcher first.");
      }
      if (current.method === "browser" && !current.simulated && current.module !== "facebook" && input.enabled && !input.authorized) {
        throw new HttpError(422, "permission_required", "Confirm platform permission before enabling this source.");
      }
      // An interval edit also advances the revision. Never let it resume a suspended board.
      if (current.module === "jobs" && current.method === "browser" && !current.simulated
          && current.enabled && input.enabled !== false && sourceProjection(current, restoreHold).health === "blocked") {
        throw new HttpError(409, "board_blocked", "Pause the blocked search before changing its settings.");
      }
      if (restoreHold && input.enabled === true) throw unavailable();
      const result = (await db.query<{ outcome: string }>("select app.update_discovery_source($1,$2,$3,$4) as outcome",
        [id, input.expected_version, input.enabled ?? null, input.interval_minutes ?? null])).rows[0].outcome;
      if (result === "conflict") throw conflict();
      if (result === "unavailable") throw unavailable();
      if (result === "invalid_interval") throw new HttpError(422, "invalid_interval", "This source does not support that interval.");
      const updated = await readSource(db, id);
      if (!updated) throw notFound();
      return sourceProjection(updated, restoreHold);
    });
    response.json(saved);
  });
  router.get("/discovery/sources/:id/runs", async (request, response) => {
    const identity = response.locals.candidate as CandidateIdentity;
    const id = readId(request.params.id);
    const input = parseInput(runsQuery, request.query);
    const scope = `${identity.userId}:runs:${id}`;
    const result = await transaction(identity, async db => {
      if (!await readSource(db, id)) throw notFound();
      const rows = await listRuns(db, { sourceId: id, limit: input.limit + 1, anchor: readCursor(input.cursor, scope) });
      return page(rows, input.limit, scope);
    });
    response.json(result);
  });
  router.get("/discovery/sources/:id/previews", async (request, response) => {
    const identity = response.locals.candidate as CandidateIdentity;
    const id = readId(request.params.id);
    const input = parseInput(runsQuery, request.query);
    const scope = `${identity.userId}:previews:${id}`;
    const result = await transaction(identity, async db => {
      const source = await readSource(db, id);
      if (!source || source.module !== "jobs") throw notFound();
      if (source.method === "browser" && !source.simulated && jobSearchPages.some(board => board.platform === source.platform)) {
        const rows = await listBoardPostings(db, { sourceId: id, anchor: readCursor(input.cursor, scope), limit: input.limit + 1 });
        return page(rows.filter(row => directJobLink(source.platform, row.link) === row.link), input.limit, scope);
      }
      if (source.method !== "alert") throw notFound();
      const rows = await listJobPreviews(db, { sourceId: id, anchor: readCursor(input.cursor, scope), limit: input.limit + 1 });
      return page(rows, input.limit, scope);
    });
    response.json(result);
  });
}
