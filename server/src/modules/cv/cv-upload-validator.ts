import type { Request } from "express";
import Busboy from "busboy";
import { fromBuffer } from "yauzl";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";

export const maxCvBytes = 10 * 1024 * 1024;
const types = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } as const;

interface MultipartCv {
  id: string;
  filename: string;
  contentType: string;
  bytes: Buffer;
}

export interface CvUpload extends MultipartCv {
  extension: keyof typeof types;
}

const invalidMultipart = () => new HttpError(422, "invalid_upload", "Provide one CV ID and one file.");
const oversized = () => new HttpError(413, "body_too_large", "The CV exceeds 10 MiB.");
const unsupported = () => new HttpError(415, "unsupported_file", "Upload a valid PDF or DOCX file.");

function readMultipart(request: Request): Promise<MultipartCv> {
  const mediaType = request.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "multipart/form-data") throw unsupported();
  return new Promise((resolve, reject) => {
    let stream;
    try {
      stream = Busboy({
        headers: request.headers,
        limits: { fileSize: maxCvBytes + 1, files: 1, fields: 1, fieldSize: 100, parts: 3, headerPairs: 24 },
      });
    } catch {
      reject(invalidMultipart());
      return;
    }
    let id = "";
    let filename = "";
    let contentType = "";
    let bytes = 0;
    let invalid = false;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    stream.on("field", (name, value, info) => {
      if (name !== "cv_id" || info.valueTruncated || info.nameTruncated) invalid = true;
      id = value;
    });
    stream.on("file", (name, file, info) => {
      if (name !== "file") invalid = true;
      filename = (info.filename ?? "").trim().normalize("NFC");
      contentType = info.mimeType.toLowerCase();
      file.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= maxCvBytes) chunks.push(chunk);
      });
      file.on("limit", () => { tooLarge = true; });
      file.on("error", () => reject(invalidMultipart()));
    });
    for (const limit of ["filesLimit", "fieldsLimit", "partsLimit"]) {
      stream.on(limit, () => { invalid = true; });
    }
    stream.on("error", () => reject(invalidMultipart()));
    request.once("aborted", () => {
      stream.destroy();
      reject(invalidMultipart());
    });
    stream.on("close", () => {
      if (tooLarge || bytes > maxCvBytes) { reject(oversized()); return; }
      if (invalid || !z.uuid().safeParse(id).success || filename.length < 1 || filename.length > 180
        || /[\/\\\x00-\x1f\x7f]/.test(filename) || bytes === 0) {
        reject(invalidMultipart());
        return;
      }
      resolve({ id, filename, contentType, bytes: Buffer.concat(chunks, bytes) });
    });
    request.pipe(stream);
  });
}

function hasDocxStructure(bytes: Buffer): Promise<boolean> {
  return new Promise(resolve => {
    fromBuffer(bytes, { lazyEntries: true, strictFileNames: true }, (error, archive) => {
      if (error || !archive) { resolve(false); return; }
      let total = 0;
      let hasContentTypes = false;
      let hasDocument = false;
      archive.on("error", () => resolve(false));
      archive.on("entry", entry => {
        total += entry.uncompressedSize;
        if (archive.entryCount > 2_000 || total > 50 * 1024 * 1024 || entry.isEncrypted()) {
          archive.close();
          resolve(false);
          return;
        }
        hasContentTypes ||= entry.fileName === "[Content_Types].xml";
        hasDocument ||= entry.fileName === "word/document.xml";
        archive.readEntry();
      });
      archive.on("end", () => resolve(hasContentTypes && hasDocument));
      archive.readEntry();
    });
  });
}

export async function parseCvUpload(request: Request): Promise<CvUpload> {
  const upload = await readMultipart(request);
  if (upload.filename.toLowerCase().endsWith(".pdf") && upload.contentType === types.pdf
    && upload.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    return { ...upload, extension: "pdf" };
  }
  if (upload.filename.toLowerCase().endsWith(".docx") && upload.contentType === types.docx
    && await hasDocxStructure(upload.bytes)) {
    return { ...upload, extension: "docx" };
  }
  throw unsupported();
}
