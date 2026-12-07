import { z } from "zod";
import { applicationFileLimits, invalidHeader } from "@ojt-job-hunter/domain";

export const artifactSchema = z.object({
  kind: z.enum(["cv", "cover_letter", "ojt_document"]), file_id: z.uuid(), object_key: z.string().min(1),
  filename: z.string().min(1).max(255), size_bytes: z.int().positive().max(10 * 1024 * 1024),
  sha256: z.string().regex(/^[a-f0-9]{64}$/),
  media_type: z.enum(["application/pdf", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"]),
});
export type Artifact = z.infer<typeof artifactSchema>;
export const maxApplicationFiles = 2 + applicationFileLimits.supplementaryCount;

export function validArtifactOrder(artifacts: readonly Artifact[]): boolean {
  const supplementary = artifacts.slice(artifacts[1]?.kind === "cover_letter" ? 2 : 1);
  return artifacts[0]?.kind === "cv" && supplementary.length <= applicationFileLimits.supplementaryCount
    && supplementary.every(artifact => artifact.kind === "ojt_document")
    && new Set(artifacts.map(artifact => artifact.file_id)).size === artifacts.length
    && artifacts.reduce((sum, artifact) => sum + artifact.size_bytes, 0) <= applicationFileLimits.decodedBytes;
}

function encodeBody(bytes: Buffer): string {
  return bytes.toString("base64").match(/.{1,76}/g)?.join("\r\n") ?? "";
}

function address(value: string): string {
  if (!z.email().safeParse(value).success || invalidHeader.test(value)) throw new Error("Invalid application address.");
  return value;
}

function encodeSubject(subject: string): string {
  if (!subject.trim() || subject.length > 200 || invalidHeader.test(subject)) throw new Error("Invalid application subject.");
  // Split only between Unicode characters so each RFC 2047 encoded word decodes independently.
  const lines: string[] = [];
  let chunk = "";
  for (const character of subject) {
    if (Buffer.byteLength(chunk + character, "utf8") > 42) {
      lines.push(`=?UTF-8?B?${Buffer.from(chunk).toString("base64")}?=`);
      chunk = "";
    }
    chunk += character;
  }
  if (chunk) lines.push(`=?UTF-8?B?${Buffer.from(chunk).toString("base64")}?=`);
  return lines.join("\r\n ");
}

export function attachmentAsciiName(value: string) {
  return value.replace(/[^a-zA-Z0-9._ -]/g, "_").slice(-100);
}

function attachmentFilename(value: string): string[] {
  if (invalidHeader.test(value)) throw new Error("Invalid attachment filename.");
  const fallback = attachmentAsciiName(value);
  const encoded = encodeURIComponent(value).replace(/[!'()*]/g, symbol => `%${symbol.charCodeAt(0).toString(16).toUpperCase()}`);
  const tokens = encoded.match(/%[A-F0-9]{2}|./g) ?? [];
  const segments: string[] = [];
  let line = "";
  for (const token of tokens) {
    if (line.length + token.length > 43) { segments.push(line); line = ""; }
    line += token;
  }
  if (line) segments.push(line);
  return [`Content-Disposition: attachment; filename="${fallback}";`, ...segments.map((segment, index) =>
    ` filename*${segments.length === 1 ? "" : `${index}*`}=${index === 0 ? "UTF-8''" : ""}${segment}${index + 1 === segments.length ? "" : ";"}`)];
}

export function buildApplicationMessage(input: {
  from: string; to: string; subject: string; text: string; messageId: string; draftCreatedAt: string;
  attachments: { artifact: Artifact; contents: Buffer }[];
}): Buffer {
  if (!/^<ojt-[0-9a-f-]{36}@applications\.ojt-job-hunter\.invalid>$/.test(input.messageId)) {
    throw new Error("Invalid application message identity.");
  }
  const date = new Date(input.draftCreatedAt);
  if (!Number.isFinite(date.getTime())) throw new Error("Invalid draft creation time.");
  if (!input.text.trim() || input.text.length > 20_000) throw new Error("Invalid application body.");
  if (!validArtifactOrder(input.attachments.map(({ artifact }) => artifact))) throw new Error("Invalid application attachments.");
  const boundary = `ojt-${input.messageId.slice(5, 41)}`;
  const lines = [
    `From: ${address(input.from)}`, `To: ${address(input.to)}`, `Subject: ${encodeSubject(input.subject)}`,
    `Date: ${date.toUTCString().replace(/GMT$/, "+0000")}`, `Message-ID: ${input.messageId}`, "MIME-Version: 1.0",
    `Content-Type: multipart/mixed; boundary="${boundary}"`, "", `--${boundary}`, "Content-Type: text/plain; charset=UTF-8",
    "Content-Transfer-Encoding: base64", "", encodeBody(Buffer.from(input.text.replace(/\r?\n/g, "\r\n"), "utf8")),
  ];
  for (const { artifact, contents } of input.attachments) {
    lines.push(`--${boundary}`, `Content-Type: ${artifact.media_type}`, ...attachmentFilename(artifact.filename),
      "Content-Transfer-Encoding: base64", "", encodeBody(contents));
  }
  lines.push(`--${boundary}--`, "");
  const raw = Buffer.from(lines.join("\r\n"));
  if (raw.length > applicationFileLimits.mimeBytes) throw new Error("Application MIME limit exceeded.");
  return raw;
}
