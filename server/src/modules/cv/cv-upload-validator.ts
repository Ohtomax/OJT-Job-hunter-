import type { Request } from "express";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { maxDocumentBytes, parsePrivateUpload } from "../../integrations/private-upload.js";

export const maxCvBytes = maxDocumentBytes;

export interface CvUpload {
  id: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
  extension: "pdf" | "docx";
}

export async function parseCvUpload(request: Request): Promise<CvUpload> {
  const { metadata: id, ...upload } = await parsePrivateUpload(request, ["cv_id"], "CV", ({ cv_id }) => {
    const parsed = z.uuid().safeParse(cv_id);
    if (!parsed.success) throw new HttpError(422, "invalid_upload", "Provide one CV ID and one file.");
    return parsed.data;
  });
  return { id, ...upload };
}
