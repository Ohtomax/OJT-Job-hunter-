import { documentCategories, documentPurposes, documentStatuses } from "@ojt-job-hunter/domain";
import type { Request } from "express";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { parsePrivateUpload } from "../../integrations/private-upload.js";

const uuid = z.uuid().transform(value => value.toLowerCase());
const category = z.enum(documentCategories);
const purpose = z.enum(documentPurposes);
const metadata = z.strictObject({ document_id: uuid, category, purpose, application_id: uuid.optional() });
const query = z.strictObject({
  category: category.optional(), purpose: purpose.optional(), application_id: uuid.optional(),
  status: z.enum(documentStatuses).optional(), cursor: z.string().optional(),
  limit: z.string().regex(/^\d{1,3}$/).transform(Number).pipe(z.int().min(1).max(100)).default(50),
});

export const documentNotFound = () => new HttpError(404, "document_not_found", "This document could not be found.");

export function parseDocumentId(value: unknown) {
  const parsed = uuid.safeParse(value);
  if (!parsed.success) throw documentNotFound();
  return parsed.data;
}

export function parseDocumentList(value: unknown) {
  const parsed = query.safeParse(value);
  if (!parsed.success) throw new HttpError(422, "invalid_document_filters", "Check the document filters.");
  return parsed.data;
}

export function parseDocumentUpload(request: Request) {
  return parsePrivateUpload(request, Object.keys(metadata.shape), "OJT document", value => {
    const parsed = metadata.safeParse(value);
    if (!parsed.success) throw new HttpError(422, "invalid_upload", "Choose a form category and document purpose.");
    return parsed.data;
  });
}

export type DocumentList = ReturnType<typeof parseDocumentList>;
export type DocumentUpload = Awaited<ReturnType<typeof parseDocumentUpload>>;
