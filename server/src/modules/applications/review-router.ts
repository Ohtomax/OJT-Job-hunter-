import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { parseApproval, parseDraftPatch, parseVersionCommand } from "./review-input.js";
import { createApplicationReview } from "./review-service.js";

export function applicationId(value: unknown): string {
  const result = z.uuid().safeParse(value);
  if (!result.success) throw new HttpError(404, "application_not_found", "This application could not be found.");
  return result.data.toLowerCase();
}

export function mountApplicationReview(router: Router, pool: Pick<Pool, "connect">, storage?: CandidateStorage) {
  const review = createApplicationReview(pool, storage);
  router.patch("/applications/:id/draft", async (request, response) => {
    const id = applicationId(request.params.id);
    response.json(await review.edit(response.locals.candidate as CandidateIdentity, id, parseDraftPatch(request.body)));
  });
  router.post("/applications/:id/approve", async (request, response) => {
    const id = applicationId(request.params.id);
    response.status(202).json(await review.approve(response.locals.candidate as CandidateIdentity, id, parseApproval(request.body)));
  });
  router.post("/applications/:id/close", async (request, response) => {
    const id = applicationId(request.params.id);
    response.json(await review.close(response.locals.candidate as CandidateIdentity, id, parseVersionCommand(request.body).expected_version));
  });
  router.post("/applications/:id/portal-submission", async (request, response) => {
    const id = applicationId(request.params.id);
    response.json(await review.recordPortalSubmission(response.locals.candidate as CandidateIdentity, id, parseVersionCommand(request.body).expected_version));
  });
}
