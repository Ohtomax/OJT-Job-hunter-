import type { Router } from "express";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { createConnectionService } from "./connection-service.js";

export type LocalGmailMode = "fixture" | "sandbox" | "live";

export function mountGmailConnection(router: Router, service: ReturnType<typeof createConnectionService>, mode?: LocalGmailMode) {
  router.get("/gmail/connection", async (_request, response) => {
    const status = await service.status(response.locals.candidate as CandidateIdentity);
    if (mode && mode !== "fixture" && status.mailbox_email === "candidate@workspace.test") {
      response.status(200).json({ status: "disconnected", mailbox_email: null, connected_at: null, last_sync_at: null, mode });
      return;
    }
    response.status(200).json({ ...status, ...(mode && { mode }) });
  });
  router.delete("/gmail/connection", async (request, response) => {
    if (mode === "fixture") throw new HttpError(403, "gmail_disabled", "Gmail is disabled in fixture mode.");
    if (request.body !== undefined) {
      throw new HttpError(422, "invalid_request", "Disconnect Gmail without a request body.");
    }
    await service.disconnect(response.locals.candidate as CandidateIdentity);
    response.status(204).end();
  });
}
