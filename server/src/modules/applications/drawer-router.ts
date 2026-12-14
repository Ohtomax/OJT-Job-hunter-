import { createHash } from "node:crypto";
import type { Router } from "express";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { authorizeDrawerFile, readApplicationDrawer, readDrawerMessages } from "./drawer-repository.js";
import { applicationId } from "./review-router.js";
import { readPortalAssistPreview } from "./portal-assist.js";
import { decodeTrackerCursor, encodeTrackerCursor, invalidTrackerCursor } from "./tracker-query.js";

const messagesQuery = z.strictObject({
  message_limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).optional(),
  message_cursor: z.unknown().optional(),
});
const fileMissing = () => new HttpError(404, "file_not_found", "This application file could not be found.");
const unavailable = () => new HttpError(503, "artifact_unavailable", "This application file could not be verified or read.");
const downloadExpiry = 300;

export function mountApplicationDrawer(router: Router, pool: Pick<Pool, "connect">, storage?: CandidateStorage, portalAssist = false) {
  const run = createCandidateTransaction(pool);
  router.get("/applications/:id", async (request, response) => {
    const id = applicationId(request.params.id);
    const candidate = response.locals.candidate as CandidateIdentity;
    const parsed = messagesQuery.safeParse(request.query);
    if (!parsed.success) throw invalidTrackerCursor();
    const { message_limit: limit = 50, message_cursor } = parsed.data;
    const scope = createHash("sha256").update(JSON.stringify(["drawer-v1", candidate.userId, id])).digest("hex");
    const anchor = decodeTrackerCursor(message_cursor, scope);
    const result = await run(candidate, async db => {
      const drawer = await readApplicationDrawer(db, candidate.userId, id);
      const rows = await readDrawerMessages(db, candidate.userId, id, anchor, limit);
      const page = rows.slice(0, limit);
      const preview = portalAssist && drawer.draft && drawer.application.workflow_state === "portal_ready"
        ? await readPortalAssistPreview(db, candidate.userId, id) : null;
      return { ...drawer, messages: page.map(row => row.payload),
        ...(preview && { portal_assist: preview }),
        next_message_cursor: rows.length > limit ? encodeTrackerCursor(scope, page[page.length - 1].id) : null };
    });
    response.json(result);
  });

  router.get("/applications/:id/files/:file_id", async (request, response) => {
    const id = applicationId(request.params.id);
    const candidate = response.locals.candidate as CandidateIdentity;
    const file = z.uuid().safeParse(request.params.file_id);
    if (!file.success || !(await run(candidate, db => authorizeDrawerFile(db, id, file.data, null)))) throw fileMissing();
    const actor = await storage?.().catch(() => undefined);
    if (!actor?.signDownload) throw unavailable();
    const asset = await run(candidate, db => authorizeDrawerFile(db, id, file.data, actor.id));
    if (!asset) throw fileMissing();
    const size = Number(asset.byte_size);
    try {
      const contents = await actor.download(asset.object_key, size);
      if (contents.length !== size || !createHash("sha256").update(contents).digest().equals(asset.sha256)) throw unavailable();
      const expiresAt = new Date(Date.now() + downloadExpiry * 1_000);
      const url = await actor.signDownload(asset.object_key, downloadExpiry);
      response.json({ url, expires_at: expiresAt.toISOString() });
    } catch {
      throw unavailable();
    }
  });
}
