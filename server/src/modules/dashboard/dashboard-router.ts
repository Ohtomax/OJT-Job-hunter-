import { createHash } from "node:crypto";
import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { dashboardSources, sourceProjection } from "../discovery/discovery-repository.js";
import { dashboardDay, dashboardSnapshot, type DigestCard } from "./dashboard-repository.js";
import { jobMetrics } from "./jobs-repository.js";
import { mountJobs } from "./jobs-router.js";

const moduleName = z.enum(["jobs", "freelancer", "facebook"]);
const dashboardQuery = z.strictObject({ date: z.iso.date().refine(date => !date.startsWith("0000")).optional(),
  module: moduleName.optional(), source_id: z.uuid().optional(), cursor: z.string().max(256).optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(30) });
const cursorFields = z.tuple([z.string(), z.iso.datetime(), moduleName, z.uuid()]);

function readAnchor(cursor: string | undefined, scope: string) {
  if (cursor === undefined) return undefined;
  const bytes = Buffer.from(cursor, "base64url");
  const parsed = cursorFields.safeParse(bytes.toString("utf8").split("\n"));
  if (!parsed.success || bytes.toString("base64url") !== cursor || parsed.data[0] !== scope) {
    throw new HttpError(400, "invalid_cursor", "This cursor does not match the current dashboard view.");
  }
  const [, event_at, module, entity_id] = parsed.data;
  return { event_at, module, entity_id };
}

function nextCursor(scope: string, last: DigestCard) {
  return Buffer.from([scope, last.event_at, last.module, last.entity_id].join("\n")).toString("base64url");
}

export function mountDashboard(router: Router, pool: Pick<Pool, "connect">, restoreHold: boolean) {
  const transact = createCandidateTransaction(pool);
  mountJobs(router, transact, restoreHold);
  router.get("/dashboard", async (request, response) => {
    const parsed = dashboardQuery.safeParse(request.query);
    if (!parsed.success) throw new HttpError(422, "invalid_dashboard_input", "Choose a valid day, module and source.");
    const { date, module, source_id, cursor, limit } = parsed.data;
    const identity = response.locals.candidate as CandidateIdentity;
    const snapshot = await transact(identity, async db => {
      const day = await dashboardDay(db, identity.userId, date);
      if (!day) throw new HttpError(503, "profile_unavailable", "The local profile is unavailable.");
      const rows = await dashboardSources(db);
      if (source_id && !rows.some(source => source.id === source_id && (!module || source.module === module))) {
        throw new HttpError(422, "invalid_dashboard_source", "Choose a source registered for this module.");
      }
      const scope = createHash("sha256").update(JSON.stringify([identity.userId, day.date, day.time_zone, module, source_id])).digest("hex");
      const { counts, items } = await dashboardSnapshot(db, identity.userId, day, {
        module, sourceId: source_id, limit: limit + 1, anchor: readAnchor(cursor, scope),
      });
      const sources = rows.filter(source => !module || source.module === module).map(source => sourceProjection(source, restoreHold));
      const discovery = (!module || module === "jobs") && (!source_id || sources.some(row => row.id === source_id && row.operating_state))
        ? await jobMetrics(db, identity.userId, day, source_id) : undefined;
      return { ...day, counts, sources, discovery, items: items.slice(0, limit),
        next_cursor: items.length > limit ? nextCursor(scope, items[limit - 1]) : null };
    }, "repeatable read");
    response.json(snapshot);
  });
}
