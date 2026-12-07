import type { Request } from "express";
import Busboy from "busboy";
import { fromBuffer } from "yauzl";
import { HttpError } from "../http/errors.js";

export const maxDocumentBytes = 10 * 1024 * 1024;
const types = { pdf: "application/pdf", docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" } as const;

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

const unsupported = (label: string) => new HttpError(415, "unsupported_file", `Upload a valid ${label} PDF or DOCX file.`);

function readMultipart(request: Request, fields: readonly string[], label: string) {
  const invalidMultipart = () => new HttpError(422, "invalid_upload", `Provide valid ${label} metadata and one file.`);
  const oversized = () => new HttpError(413, "body_too_large", `The ${label} exceeds 10 MiB.`);
  const mediaType = request.get("Content-Type")?.split(";")[0].trim().toLowerCase();
  if (mediaType !== "multipart/form-data") throw unsupported(label);
  return new Promise<{ metadata: Record<string, string>; filename: string; contentType: string; bytes: Buffer }>((resolve, reject) => {
    let stream;
    try {
      stream = Busboy({
        headers: request.headers,
        limits: { fileSize: maxDocumentBytes + 1, files: 1, fields: fields.length, fieldSize: 100, parts: fields.length + 2, headerPairs: 24 },
      });
    } catch {
      reject(invalidMultipart());
      return;
    }
    const metadata: Record<string, string> = {};
    let filename = "";
    let contentType = "";
    let bytes = 0;
    let invalid = false;
    let tooLarge = false;
    const chunks: Buffer[] = [];
    stream.on("field", (name, value, info) => {
      if (!fields.includes(name) || Object.hasOwn(metadata, name) || info.valueTruncated || info.nameTruncated) {
        invalid = true;
      } else metadata[name] = value;
    });
    stream.on("file", (name, file, info) => {
      if (name !== "file") invalid = true;
      filename = (info.filename ?? "").trim().normalize("NFC");
      contentType = info.mimeType.toLowerCase();
      file.on("data", (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes <= maxDocumentBytes) chunks.push(chunk);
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
      if (tooLarge || bytes > maxDocumentBytes) { reject(oversized()); return; }
      if (invalid || filename.length < 1 || filename.length > 180
        || /[\/\\\x00-\x1f\x7f]/.test(filename) || bytes === 0) {
        reject(invalidMultipart());
        return;
      }
      resolve({ metadata, filename, contentType, bytes: Buffer.concat(chunks, bytes) });
    });
    request.pipe(stream);
  });
}

export async function parsePrivateUpload<Metadata>(request: Request, fields: readonly string[], label: string,
  parseMetadata: (metadata: Record<string, string>) => Metadata) {
  const { metadata, ...upload } = await readMultipart(request, fields, label);
  const fieldsValue = parseMetadata(metadata);
  if (upload.filename.toLowerCase().endsWith(".pdf") && upload.contentType === types.pdf
    && upload.bytes.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    return { ...upload, metadata: fieldsValue, extension: "pdf" as const };
  }
  if (upload.filename.toLowerCase().endsWith(".docx") && upload.contentType === types.docx
    && await hasDocxStructure(upload.bytes)) {
    return { ...upload, metadata: fieldsValue, extension: "docx" as const };
  }
  throw unsupported(label);
}
