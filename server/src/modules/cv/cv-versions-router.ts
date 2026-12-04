import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { createCvVersionsService, cvNotFound, invalidCvCursor } from "./cv-versions-service.js";

const idSchema = z.uuid();
const limitSchema = z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100));
const listInput = z.strictObject({ cursor: z.string().max(100).optional(), limit: limitSchema.optional() });
const activationInput = z.strictObject({ expected_version: z.int().positive() });

export function mountCvVersions(router: Router, pool: Pick<Pool, "connect">) {
  const service = createCvVersionsService(pool);
  router.get("/cvs", async (request, response) => {
    const parsed = listInput.safeParse(request.query);
    if (!parsed.success) throw new HttpError(422, "invalid_cv_query", "Use a page size from 1 to 100.");
    let anchor: string | null = null;
    if (parsed.data.cursor !== undefined) {
      const cursor = parsed.data.cursor;
      const decoded = Buffer.from(cursor, "base64url");
      const id = idSchema.safeParse(decoded.toString("utf8"));
      if (!id.success || decoded.toString("base64url") !== cursor) throw invalidCvCursor();
      anchor = id.data;
    }
    response.json(await service.list(response.locals.candidate as CandidateIdentity, anchor, parsed.data.limit ?? 50));
  });
  router.get("/cvs/:id", async (request, response) => {
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) throw cvNotFound();
    response.json(await service.detail(response.locals.candidate as CandidateIdentity, id.data));
  });
  router.post("/cvs/:id/activate", async (request, response) => {
    const id = idSchema.safeParse(request.params.id);
    if (!id.success) throw cvNotFound();
    const parsed = activationInput.safeParse(request.body);
    if (!parsed.success) throw new HttpError(422, "invalid_version", "Provide the current profile version.");
    response.json(await service.activate(response.locals.candidate as CandidateIdentity, id.data, parsed.data.expected_version));
  });
}
