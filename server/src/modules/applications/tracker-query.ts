import { createHash } from "node:crypto";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";

const integer = (min: number, max: number) => z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(min).max(max));
const filters = {
  q: z.string().trim().min(1).max(120).transform(value => value.toLowerCase()).optional(),
  platform: z.string().regex(/^[a-z0-9_-]{1,50}$/).optional(),
  workflow_state: z.enum(["draft_pending", "needs_review", "queued", "sending", "delivery_unknown", "sent", "portal_ready", "portal_submitted", "closed"]).optional(),
  status: z.enum(["prospect", "applied", "replied", "interview_invite", "assessment", "rejected", "withdrawn"]).optional(),
  method: z.enum(["direct_email", "external_portal"]).optional(),
  min_score: integer(0, 100).optional(), max_score: integer(0, 100).optional(),
  applied_from: z.iso.date().optional(), applied_to: z.iso.date().optional(),
  due: z.enum(["overdue", "today", "upcoming", "none"]).optional(),
  sort: z.enum(["company", "role", "match_score", "applied_at", "follow_up_due_at", "created_at"]).default("created_at"),
  direction: z.enum(["asc", "desc"]).default("desc"),
};
const pageSchema = z.strictObject({ ...filters, limit: integer(1, 100).optional(), cursor: z.unknown().optional() });
const exportSchema = z.strictObject({ ...filters, format: z.enum(["csv", "xlsx"]) });
export type GridQuery = z.output<z.ZodObject<typeof filters>>;
export const trackerFilters = z.strictObject(filters);

export function checkGridRange(query: GridQuery): void {
  if ((query.min_score ?? 0) > (query.max_score ?? 100)
    || (query.applied_from && query.applied_to && query.applied_from > query.applied_to)) throw invalidGridQuery();
}

export function invalidGridQuery() {
  return new HttpError(422, "invalid_tracker_query", "Check the tracker filters and page size.");
}

export function invalidTrackerCursor() {
  return new HttpError(400, "invalid_cursor", "This cursor is invalid for the current query.");
}

export function parseTrackerPage(value: unknown) {
  const parsed = pageSchema.safeParse(value);
  if (!parsed.success) throw invalidGridQuery();
  const { limit = 50, cursor, ...query } = parsed.data;
  checkGridRange(query);
  return { query, limit, cursor };
}

export function parseTrackerExport(value: unknown) {
  const parsed = exportSchema.safeParse(value);
  if (!parsed.success) throw invalidGridQuery();
  const { format, ...query } = parsed.data;
  checkGridRange(query);
  return { format, query };
}

export function trackerScope(owner: string, query: GridQuery): string {
  return createHash("sha256").update(JSON.stringify(["tracker-v1", owner, query])).digest("hex");
}

export const encodeTrackerCursor = (scope: string, id: string) => Buffer.from(JSON.stringify([scope, id])).toString("base64url");
const cursorShape = z.tuple([z.string().regex(/^[a-f0-9]{64}$/), z.uuid()]);

export function decodeTrackerCursor(value: unknown, scope: string): string | null {
  if (value === undefined) return null;
  if (typeof value !== "string" || value.length < 1 || value.length > 200) throw invalidTrackerCursor();
  try {
    const decoded = Buffer.from(value, "base64url");
    const parsed = cursorShape.safeParse(JSON.parse(decoded.toString("utf8")));
    if (decoded.toString("base64url") === value && parsed.success && parsed.data[0] === scope) return parsed.data[1];
  } catch { /* The cursor is client-controlled. */ }
  throw invalidTrackerCursor();
}
