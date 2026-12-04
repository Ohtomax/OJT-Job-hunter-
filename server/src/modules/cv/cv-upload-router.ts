import type { Router } from "express";
import { HttpError } from "../../http/errors.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import type { createCvUploadService } from "./cv-upload-service.js";
import { parseCvUpload } from "./cv-upload-validator.js";

export function mountCvUpload(router: Router, store?: ReturnType<typeof createCvUploadService>) {
  let active = 0;
  router.post("/cvs", async (request, response) => {
    if (!store || active >= 8) {
      throw new HttpError(503, "upload_unavailable", "CV uploads are temporarily unavailable.");
    }
    active += 1;
    try {
      const upload = await parseCvUpload(request);
      const result = await store(response.locals.candidate as CandidateIdentity, upload);
      response.status(result.created ? 202 : 200).json(result.cv);
    } finally {
      active -= 1;
    }
  });
}
