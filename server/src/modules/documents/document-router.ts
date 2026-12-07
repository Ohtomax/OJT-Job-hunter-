import type { Router } from "express";
import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import type { CandidateStorage } from "../../integrations/candidate-storage.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { parseDocumentId, parseDocumentList, parseDocumentUpload } from "./document-input.js";
import { createDocumentService } from "./document-service.js";

export function mountDocuments(router: Router, pool: Pick<Pool, "connect">, storage?: CandidateStorage) {
  const documents = createDocumentService(pool, storage);
  let active = 0;

  router.post("/documents", async (request, response) => {
    if (!storage || active >= 8) throw new HttpError(503, "upload_unavailable", "Document uploads are temporarily unavailable.");
    active += 1;
    try {
      const result = await documents.upload(response.locals.candidate as CandidateIdentity, await parseDocumentUpload(request));
      response.status(result.created ? 202 : 200).json(result.document);
    } finally {
      active -= 1;
    }
  });
  router.get("/documents", async (request, response) => {
    response.json(await documents.list(response.locals.candidate as CandidateIdentity, parseDocumentList(request.query)));
  });
  router.get("/documents/:id", async (request, response) => {
    response.json(await documents.detail(response.locals.candidate as CandidateIdentity, parseDocumentId(request.params.id)));
  });
  router.get("/documents/:id/file", async (request, response) => {
    response.json(await documents.download(response.locals.candidate as CandidateIdentity, parseDocumentId(request.params.id)));
  });
}
