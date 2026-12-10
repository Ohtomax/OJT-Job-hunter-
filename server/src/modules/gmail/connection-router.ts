import type { Router } from "express";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { createConnectionService } from "./connection-service.js";

export function mountGmailConnection(router: Router, service: ReturnType<typeof createConnectionService>, options?: { enabled: boolean }) {
  router.get("/gmail/connection", async (_request, response) => {
    const status = await service.status(response.locals.candidate as CandidateIdentity);
    if (options?.enabled && status.mailbox_email === "candidate@workspace.test") {
      response.status(200).json({ status: "disconnected", mailbox_email: null, connected_at: null, last_sync_at: null, mode: "sandbox" });
      return;
    }
    response.status(200).json({ ...status, ...(options && { mode: options.enabled ? "sandbox" : "fixture" }) });
  });
  router.delete("/gmail/connection", async (request, response) => {
    if (options && !options.enabled) throw new HttpError(403, "gmail_disabled", "Gmail is disabled in fixture mode.");
    if (request.body !== undefined) {
      throw new HttpError(422, "invalid_request", "Disconnect Gmail without a request body.");
    }
    await service.disconnect(response.locals.candidate as CandidateIdentity);
    response.status(204).end();
  });
}
