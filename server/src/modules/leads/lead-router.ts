import { createHash } from "node:crypto";
import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { filtersPatch, filtersSchema, leadModules, leadPatch, leadStates } from "./lead-input.js";
import { listLeads, readLead, readPreferences } from "./lead-repository.js";

const listQuery = z.strictObject({
  module: leadModules,
  source_id: z.uuid().optional(),
  decision: z.enum(["matched", "review", "excluded"]).optional(),
  state: leadStates.optional(),
  q: z.string().trim().min(1).max(120).optional(),
  due: z.enum(["overdue", "today", "upcoming", "none"]).optional(),
  cursor: z.string().max(256).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(50),
});

function input<T>(validator: z.ZodType<T>, value: unknown): T {
  const parsed = validator.safeParse(value);
  if (!parsed.success) throw new HttpError(422, "invalid_lead_input", "Check the request fields and try again.");
  return parsed.data;
}
const missingLead = () => new HttpError(404, "lead_not_found", "This lead could not be found.");
const stale = () => new HttpError(409, "version_conflict", "This record changed. Refresh and try again.");

function readId(value: unknown) {
  const parsed = z.uuid().safeParse(value);
  if (!parsed.success) throw missingLead();
  return parsed.data;
}
function cursorAnchor(cursor: string | undefined, digest: string) {
  if (cursor === undefined) return undefined;
  const decoded = Buffer.from(cursor, "base64url");
  const [scope, anchor, extra] = decoded.toString("utf8").split("\n");
  if (extra !== undefined || scope !== digest || decoded.toString("base64url") !== cursor || !z.uuid().safeParse(anchor).success) {
    throw new HttpError(400, "invalid_cursor", "This cursor does not match the current lead list.");
  }
  return anchor;
}

export function mountLeads(router: Router, pool: Pick<Pool, "connect">) {
  const transaction = createCandidateTransaction(pool);
  router.get("/lead-preferences/:module", async (request, response) => {
    const module = input(leadModules, request.params.module);
    response.json(await transaction(response.locals.candidate, db => readPreferences(db, module)));
  });
  router.patch("/lead-preferences/:module", async (request, response) => {
    const module = input(leadModules, request.params.module);
    const { expected_version, ...patch } = input(filtersPatch, request.body);
    const updated = await transaction(response.locals.candidate, async db => {
      const { version, module: _module, ...current } = await readPreferences(db, module);
      if (version !== expected_version) throw stale();
      const filters = input(filtersSchema, { ...current, ...patch });
      const { rows } = await db.query<{ saved: boolean }>("select app.update_lead_preferences($1,$2,$3) as saved",
        [module, expected_version, JSON.stringify(filters)]);
      if (!rows[0]?.saved) throw stale();
      return readPreferences(db, module);
    });
    response.json(updated);
  });
  router.get("/leads", async (request, response) => {
    const identity = response.locals.candidate as CandidateIdentity;
    const { limit, cursor, ...filters } = input(listQuery, request.query);
    const scope = createHash("sha256").update(JSON.stringify([identity.userId, filters])).digest("hex");
    const anchor = cursorAnchor(cursor, scope);
    const rows = await transaction(identity, async db => {
      if (filters.source_id) {
        const source = (await db.query<{ module: string }>(
          "select module from app.discovery_sources where id=$1", [filters.source_id])).rows[0];
        if (!source || source.module !== filters.module) {
          throw new HttpError(422, "invalid_lead_source", "Choose a source registered for this module.");
        }
      }
      return listLeads(db, { ...filters, anchor, limit: limit + 1 });
    });
    const items = rows.slice(0, limit);
    response.json({ items, next_cursor: rows.length > limit
      ? Buffer.from(`${scope}\n${items[items.length - 1].id}`).toString("base64url") : null });
  });
  router.get("/leads/:id", async (request, response) => {
    const id = readId(request.params.id);
    const lead = await transaction(response.locals.candidate, db => readLead(db, id));
    if (!lead) throw missingLead();
    response.json(lead);
  });
  router.patch("/leads/:id", async (request, response) => {
    const id = readId(request.params.id);
    const { expected_version, ...patch } = input(leadPatch, request.body);
    const lead = await transaction(response.locals.candidate, async db => {
      const { rows } = await db.query<{ outcome: string }>("select app.update_candidate_lead($1,$2,$3) as outcome",
        [id, expected_version, JSON.stringify(patch)]);
      if (rows[0].outcome === "missing") throw missingLead();
      if (rows[0].outcome === "conflict") throw stale();
      if (rows[0].outcome !== "updated") throw new HttpError(409, "invalid_lead_state", "This change is unavailable for the current lead state.");
      return readLead(db, id);
    });
    response.json(lead);
  });
  router.delete("/leads/:id", async (request, response) => {
    const id = readId(request.params.id);
    const { expected_version } = input(z.strictObject({ expected_version: z.int().min(1) }), request.body);
    const result = await transaction(response.locals.candidate, async db =>
      (await db.query<{ outcome: string }>("select app.delete_candidate_lead($1,$2) as outcome", [id, expected_version])).rows[0].outcome);
    if (result === "missing") throw missingLead();
    if (result !== "deleted") throw stale();
    response.status(204).end();
  });
}
