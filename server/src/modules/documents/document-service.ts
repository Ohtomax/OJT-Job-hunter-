import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { decodeTrackerCursor, encodeTrackerCursor } from "../applications/tracker-query.js";
import { provisionProfile } from "../profile/profile-repository.js";
import { documentNotFound, type DocumentList, type DocumentUpload } from "./document-input.js";
import { documentResponse, findDocument, listDocuments, ownsDocumentApplication } from "./document-repository.js";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest();
const conflict = () => new HttpError(409, "id_conflict", "This document ID already belongs to a different upload.");
const uploadUnavailable = () => new HttpError(503, "upload_unavailable", "Retry the upload using the same document ID.");
const artifactUnavailable = () => new HttpError(503, "artifact_unavailable", "This document is temporarily unavailable.");
const notReady = () => new HttpError(409, "document_not_ready", "Only documents that pass safety checks can be downloaded.");

export function createDocumentService(pool: Pick<Pool, "connect">, storage?: CandidateStorage) {
  const run = createCandidateTransaction(pool);

  async function detail(owner: CandidateIdentity, id: string) {
    const row = await run(owner, db => findDocument(db, owner.userId, id));
    if (!row) throw documentNotFound();
    return documentResponse(row);
  }

  return {
    detail,
    list: (owner: CandidateIdentity, { cursor, limit, ...filters }: DocumentList) => run(owner, async db => {
      const scope = hash(JSON.stringify(["documents-v1", owner.userId, filters])).toString("hex");
      const anchor = decodeTrackerCursor(cursor, scope);
      if (filters.application_id && !await ownsDocumentApplication(db, owner.userId, filters.application_id)) {
        throw documentNotFound();
      }
      if (anchor && !await findDocument(db, owner.userId, anchor)) {
        throw new HttpError(400, "invalid_cursor", "This document page cursor is invalid.");
      }
      const rows = await listDocuments(db, owner.userId, filters, anchor, limit + 1);
      const items = rows.slice(0, limit).map(documentResponse);
      const last = items.at(-1);
      return { items, next_cursor: rows.length > limit && last ? encodeTrackerCursor(scope, last.id) : null };
    }),

    async upload(owner: CandidateIdentity, upload: DocumentUpload) {
      const { document_id: id, category, purpose, application_id: application } = upload.metadata;
      const checksum = hash(upload.bytes);
      const requestHash = hash(JSON.stringify([
        category, purpose, application ?? null, upload.filename, upload.contentType, checksum.toString("hex"),
      ]));
      try {
        const existing = await run(owner, async db => {
          await provisionProfile(db);
          const { rows } = await db.query<{ digest: Buffer | null }>("select app.document_upload_digest($1) as digest", [id]);
          return rows[0]?.digest;
        });
        if (existing) {
          if (!existing.equals(requestHash)) throw conflict();
          return { created: false, document: await detail(owner, id) };
        }
        if (!storage) throw uploadUnavailable();
        const actor = await storage();
        const attempt = randomUUID();
        const key = await run(owner, async db => (await db.query<{ key: string | null }>(
          "select app.prepare_document_upload($1,$2,$3,$4,$5) as key", [id, attempt, actor.id, upload.extension, application],
        )).rows[0]?.key);
        if (!key) throw documentNotFound();

        // The reservation identifies the object for the sweeper even if the upload acknowledgement is lost.
        await actor.upload(key, upload.bytes, upload.contentType);
        return await run(owner, async db => {
          const { rows } = await db.query<{ result: string }>(
            "select app.finalize_document_upload($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as result",
            [id, attempt, category, purpose, application, upload.filename, upload.contentType,
              upload.bytes.length, checksum, requestHash],
          );
          const result = rows[0]?.result;
          if (result === "conflict") throw conflict();
          if (result === "missing") throw documentNotFound();
          if (result !== "created" && result !== "replay") throw uploadUnavailable();
          const row = await findDocument(db, owner.userId, id);
          if (!row) throw uploadUnavailable();
          return { created: result === "created", document: documentResponse(row) };
        });
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw uploadUnavailable();
      }
    },

    async download(owner: CandidateIdentity, id: string) {
      if ((await detail(owner, id)).status !== "ready") throw notReady();
      try {
        const actor = await storage?.();
        if (!actor?.signDownload) throw artifactUnavailable();
        const file = await run(owner, async db => (await db.query<{
          object_key: string; byte_size: string; sha256: Buffer; status: string;
        }>("select * from app.authorize_document_download($1,$2)", [id, actor.id])).rows[0]);
        if (!file) throw documentNotFound();
        if (file.status !== "ready") throw notReady();
        const size = Number(file.byte_size);
        const bytes = await actor.download(file.object_key, size);
        if (bytes.length !== size || !hash(bytes).equals(file.sha256)) throw artifactUnavailable();
        const expiresAt = new Date(Date.now() + 300_000).toISOString();
        return { url: await actor.signDownload(file.object_key, 300), expires_at: expiresAt };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        throw artifactUnavailable();
      }
    },
  };
}
