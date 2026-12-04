import { readFile } from "node:fs/promises";
import fontkit from "@pdf-lib/fontkit";
import { PDFDocument, PageSizes, type PDFFont } from "pdf-lib";

const subsets = ["latin", "latin-ext", "vietnamese", "cyrillic", "cyrillic-ext", "greek", "greek-ext", "devanagari"];
const fontBytes = new Map<string, Promise<Buffer>>();
const letterSize = 11;
const margin = 60;
const lineHeight = 17;

export class UnsupportedLetterText extends Error {}

export async function renderLetterPdf(text: string): Promise<Buffer> {
  const document = await PDFDocument.create({ updateMetadata: false });
  document.registerFontkit(fontkit);
  document.setTitle("Cover letter");

  const pending = new Set(Array.from(text.normalize("NFC").replace(/[\r\n]/g, ""), character => character.codePointAt(0)!));
  const fonts = new Map<number, PDFFont>();
  for (const subset of subsets) {
    if (!pending.size) break;
    let bytes = fontBytes.get(subset);
    if (!bytes) {
      const url = import.meta.resolve(`@fontsource/noto-sans/files/noto-sans-${subset}-400-normal.woff`);
      bytes = readFile(new URL(url));
      fontBytes.set(subset, bytes);
    }
    const font = await document.embedFont(await bytes, { subset: true });
    for (const code of font.getCharacterSet()) {
      if (pending.delete(code)) fonts.set(code, font);
    }
  }
  if (pending.size) throw new UnsupportedLetterText("Some glyphs are unavailable in the letter fonts.");

  function runs(value: string) {
    const spans: { font: PDFFont; text: string }[] = [];
    for (const character of value) {
      const font = fonts.get(character.codePointAt(0)!)!;
      const previous = spans.at(-1);
      if (previous?.font === font) previous.text += character;
      else spans.push({ font, text: character });
    }
    return spans;
  }
  const width = (value: string) => runs(value).reduce((total, span) => total + span.font.widthOfTextAtSize(span.text, letterSize), 0);
  const available = PageSizes.A4[0] - margin * 2;
  let page = document.addPage(PageSizes.A4);
  let y = page.getHeight() - margin;
  function draw(value: string) {
    if (y < margin) { page = document.addPage(PageSizes.A4); y = page.getHeight() - margin; }
    let x = margin;
    for (const span of runs(value)) {
      page.drawText(span.text, { x, y, size: letterSize, font: span.font });
      x += span.font.widthOfTextAtSize(span.text, letterSize);
    }
    y -= lineHeight;
  }

  for (const paragraph of text.normalize("NFC").split(/\r?\n/)) {
    if (!paragraph) { y -= lineHeight / 2; continue; }
    let line = "";
    for (const word of paragraph.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (width(next) <= available) { line = next; continue; }
      if (line) draw(line);
      line = "";
      for (const character of word) {
        if (width(line + character) > available) { draw(line); line = ""; }
        line += character;
      }
    }
    if (line) draw(line);
  }
  return Buffer.from(await document.save());
}
