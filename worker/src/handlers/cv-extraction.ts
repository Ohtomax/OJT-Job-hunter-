import { XMLParser, XMLValidator } from "fast-xml-parser";
import { fromBuffer } from "yauzl";

interface SourceLine { text: string; reference: string }
interface CvSkill { name: string; reference: string }
interface CvEntry { title: string; description: string; reference: string }

export interface CvEvidence {
  skills: CvSkill[];
  projects: CvEntry[];
  experience: CvEntry[];
}
export type ParseFailure = "encrypted_file" | "unsafe_document" | "no_extractable_text" | "document_limits";
export type ExtractionResult =
  | { text: string; evidence: CvEvidence }
  | { failure: ParseFailure };

export class InvalidCv extends Error {
  constructor(readonly code: ParseFailure) { super(code); }
}

const pdfType = "application/pdf";
const maxText = 500_000;
const maxXml = 8 * 1024 * 1024;

function cleaned(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
}

async function readPdf(bytes: Uint8Array): Promise<SourceLine[]> {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({
    data: bytes, stopAtErrors: true, useSystemFonts: false, disableFontFace: true,
    disableAutoFetch: true, disableRange: true, disableStream: true, useWorkerFetch: false,
    verbosity: 0,
  });
  const lines: SourceLine[] = [];
  try {
    const doc = await task.promise;
    if (doc.numPages > 30) throw new InvalidCv("document_limits");
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo += 1) {
      const page = await doc.getPage(pageNo);
      const text = await page.getTextContent();
      let current = "";
      let lastY: number | undefined;
      let lineNo = 0;
      function flush() {
        const value = cleaned(current);
        if (value) lines.push({ text: value, reference: `page ${pageNo}, line ${++lineNo}` });
        current = "";
      }
      for (const item of text.items) {
        if (!("str" in item)) continue;
        const y = item.transform[5];
        if (lastY !== undefined && Math.abs(y - lastY) > 2) flush();
        lastY = y;
        current += `${current ? " " : ""}${item.str}`;
        if (item.hasEOL) flush();
      }
      flush();
      page.cleanup();
    }
    return lines;
  } catch (error) {
    if (error instanceof InvalidCv) throw error;
    if (error instanceof Error && error.name === "PasswordException") throw new InvalidCv("encrypted_file");
    throw new InvalidCv("unsafe_document");
  } finally {
    await task.destroy();
  }
}

async function readDocxXml(bytes: Uint8Array): Promise<string> {
  return new Promise((resolve, reject) => {
    const unsafe = () => reject(new InvalidCv("unsafe_document"));
    fromBuffer(Buffer.from(bytes), { lazyEntries: true, strictFileNames: true }, (error, archive) => {
      if (error || !archive) { unsafe(); return; }
      archive.on("error", unsafe);
      archive.on("end", unsafe);
      archive.on("entry", entry => {
        if (entry.fileName !== "word/document.xml") { archive.readEntry(); return; }
        if (entry.isEncrypted() || entry.uncompressedSize > maxXml) {
          archive.close();
          reject(new InvalidCv(entry.isEncrypted() ? "encrypted_file" : "document_limits"));
          return;
        }
        archive.openReadStream(entry, (openError, stream) => {
          if (openError || !stream) { archive.close(); unsafe(); return; }
          const chunks: Buffer[] = [];
          let size = 0;
          stream.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > maxXml) stream.destroy(new InvalidCv("document_limits"));
            else chunks.push(chunk);
          });
          stream.on("error", (cause) => { archive.close(); reject(cause instanceof InvalidCv ? cause : new InvalidCv("unsafe_document")); });
          stream.on("end", () => { archive.close(); resolve(Buffer.concat(chunks).toString("utf8")); });
        });
      });
      archive.readEntry();
    });
  });
}

function paragraphs(xml: string): SourceLine[] {
  if (/<!DOCTYPE|<!ENTITY/i.test(xml) || XMLValidator.validate(xml) !== true) throw new InvalidCv("unsafe_document");
  const parser = new XMLParser({ preserveOrder: true, removeNSPrefix: true, processEntities: false, parseTagValue: false });
  const raw: unknown = parser.parse(xml);
  const lines: SourceLine[] = [];
  let number = 0;
  function walk(value: unknown, depth: number, textParts?: string[]) {
    if (depth > 60 || lines.length > 5_000) throw new InvalidCv("document_limits");
    if (!Array.isArray(value)) return;
    for (const node of value) {
      if (!node || typeof node !== "object") continue;
      for (const [tag, child] of Object.entries(node)) {
        if (tag === "p" && !textParts) {
          const parts: string[] = [];
          walk(child, depth + 1, parts);
          const line = cleaned(parts.join(""));
          number += 1;
          if (line) lines.push({ text: line, reference: `paragraph ${number}` });
        } else if (tag === "#text" && textParts && typeof child === "string") {
          textParts.push(child.slice(0, maxText));
        } else {
          walk(child, depth + 1, textParts);
        }
      }
    }
  }
  walk(raw, 0);
  return lines;
}

function evidenceFrom(lines: SourceLine[]): CvEvidence {
  const result: CvEvidence = { skills: [], projects: [], experience: [] };
  let section: keyof CvEvidence | undefined;
  for (const line of lines) {
    const heading = line.text.toLowerCase().replace(/:$/, "");
    if (["skills", "technical skills", "technologies"].includes(heading)) { section = "skills"; continue; }
    if (["projects", "project experience", "selected projects"].includes(heading)) { section = "projects"; continue; }
    if (["experience", "work experience", "employment"].includes(heading)) { section = "experience"; continue; }
    if (["education", "profile", "summary", "certifications", "contact", "references"].includes(heading)) {
      section = undefined;
      continue;
    }
    if (section === "skills") {
      for (const skill of line.text.split(/[,;|]/).map(part => part.replace(/^[•–-]\s*/, "").trim())) {
        if (skill && skill.length <= 120 && result.skills.length < 200
          && !result.skills.some(entry => entry.name.toLowerCase() === skill.toLowerCase())) {
          result.skills.push({ name: skill, reference: line.reference });
        }
      }
    } else if (section && result[section].length < 100) {
      result[section].push({ title: line.text.slice(0, 180), description: line.text, reference: line.reference });
    }
  }
  return result;
}

export async function extractCv(bytes: Uint8Array, type: string): Promise<ExtractionResult> {
  const lines = type === pdfType ? await readPdf(bytes) : paragraphs(await readDocxXml(bytes));
  const text = lines.map(line => line.text).join("\n");
  if (!text) return { failure: "no_extractable_text" };
  if (text.length > maxText) return { failure: "document_limits" };
  return { text, evidence: evidenceFrom(lines) };
}
