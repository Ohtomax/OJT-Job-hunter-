import { createHash } from "node:crypto";
import type { Router } from "express";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { readSource } from "../discovery/discovery-repository.js";
import { dashboardDay } from "./dashboard-repository.js";
import { listJobs, readJob, readNotice, type JobAnchor } from "./jobs-repository.js";

const page = {
  cursor: z.string().max(4096).optional(), source_id: z.uuid().optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(20),
};
const jobs = z.strictObject({
  ...page,
  q: z.string().trim().min(1).max(120).regex(/^[^\x00-\x1f]+$/).optional(),
  platform: z.enum(["linkedin", "jobstreet"]).optional(), method: z.enum(["browser", "alert"]).optional(),
  verification: z.enum(["verified", "unverified", "expired"]).optional(),
  status: z.enum(["qualified", "incomplete", "provisional", "below_threshold", "excluded", "expired"]).optional(),
  work_mode: z.enum(["remote", "hybrid", "onsite", "unknown"]).optional(),
  employment_type: z.enum(["part_time", "full_time", "mixed", "unknown"]).optional(),
  min_score: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(0).max(100)).optional(),
  date: z.iso.date().refine(day => !day.startsWith("0000")).optional(),
  ai_state: z.enum(["pending", "recommend", "review", "pass", "ineligible"]).optional(),
  sort: z.enum(["rank", "score", "date", "company", "title", "ai"]).default("rank"),
});
const notices = z.strictObject({ ...page, unread: z.enum(["true", "false"]).optional() });
const ack = z.strictObject({ read: z.literal(true) });
const empty = z.strictObject({});
const anchorSchema = z.strictObject({
  id: z.uuid(), keys: z.array(z.string().regex(/^-?\d{1,18}$/)).max(6),
  label: z.string().max(1024).regex(/^[^\x00]*$/), scope: z.string(),
});
const invalid = () => new HttpError(422, "invalid_job_input", "Check the discovery filters and try again.");
const missing = () => new HttpError(404, "job_not_found", "This discovery record is unavailable.");

function readAnchor(cursor: string | undefined, scope: string): JobAnchor | undefined {
  if (cursor === undefined) return;
  try {
    const bytes = Buffer.from(cursor, "base64url");
    const result = anchorSchema.safeParse(JSON.parse(bytes.toString("utf8")));
    if (result.success && bytes.toString("base64url") === cursor && result.data.scope === scope) return result.data;
  } catch {
    // Keep malformed and mismatched cursors indistinguishable.
  }
  throw new HttpError(400, "invalid_cursor", "This cursor does not match the current job list.");
}

export function mountJobs(router: Router, transact: ReturnType<typeof createCandidateTransaction>, restoreHold: boolean) {
  for (const path of ["jobs", "notices"] as const) {
    router.get(`/discovery/${path}`, async (request, response) => {
      const input = path === "jobs" ? jobs.safeParse(request.query) : notices.safeParse(request.query);
      if (!input.success) throw invalid();
      const { cursor, limit, ...filters } = input.data;
      const identity = response.locals.candidate as CandidateIdentity;
      response.json(await transact(identity, async db => {
        const day = await dashboardDay(db, identity.userId);
        if (!day) throw new HttpError(503, "profile_unavailable", "The local profile is unavailable.");
        if (filters.source_id) {
          const source = await readSource(db, filters.source_id);
          if (!source || source.module !== "jobs" || source.simulated) throw invalid();
        }
        const scope = createHash("sha256").update(JSON.stringify([identity.userId, day.time_zone, path, filters])).digest("hex");
        const { items, next } = await listJobs(db, identity.userId, day.time_zone,
          { sort: "notice", limit, ...filters }, readAnchor(cursor, scope));
        return { items, as_of: day.as_of, next_cursor: next
          ? Buffer.from(JSON.stringify({ ...next, scope })).toString("base64url") : null };
      }, "repeatable read"));
    });
  }
  router.get("/discovery/jobs/:id", async (request, response) => {
    const id = z.uuid().safeParse(request.params.id);
    if (!id.success) throw missing();
    if (!empty.safeParse(request.query).success) throw invalid();
    const owner = response.locals.candidate as CandidateIdentity;
    const job = await transact(owner, db => readJob(db, owner.userId, id.data));
    if (!job) throw missing();
    response.json(job);
  });
  router.patch("/discovery/notices/:id", async (request, response) => {
    if (restoreHold) throw new HttpError(409, "discovery_unavailable", "Discovery is on hold after restore.");
    const id = z.uuid().safeParse(request.params.id);
    if (!id.success) throw missing();
    if (!ack.safeParse(request.body).success || !empty.safeParse(request.query).success) throw invalid();
    const owner = response.locals.candidate as CandidateIdentity;
    const result = await transact(owner, db => readNotice(db, owner.userId, id.data));
    if (!result) throw missing();
    response.json(result);
  });
}
