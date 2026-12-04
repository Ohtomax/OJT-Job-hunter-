import type { Router } from "express";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { createConnectionService } from "./connection-service.js";

export function mountGmailConnection(router: Router, service: ReturnType<typeof createConnectionService>) {
  router.get("/gmail/connection", async (_request, response) => {
    response.status(200).json(await service.status(response.locals.candidate as CandidateIdentity));
  });
  router.delete("/gmail/connection", async (request, response) => {
    if (request.body !== undefined) {
      throw new HttpError(422, "invalid_request", "Disconnect Gmail without a request body.");
    }
    await service.disconnect(response.locals.candidate as CandidateIdentity);
    response.status(204).end();
  });
}
