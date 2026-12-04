import { compile } from "html-to-text";
import { addressParser, decodeWords } from "postal-mime";
import { z } from "zod";
import { boundedJson } from "./gmail-mailbox.js";

const opaqueId = z.string().regex(/^[\x21-\x7e]{1,255}$/);
const headersSchema = z.array(z.object({ name: z.string().max(128), value: z.string().max(10_000) })).max(250).default([]);
const partSchema = z.object({
  mimeType: z.string().max(200), filename: z.string().max(1_024).optional(), headers: headersSchema,
  body: z.object({ attachmentId: z.string().optional(), size: z.int().nonnegative().optional(), data: z.string().max(8 * 1024 * 1024).optional() }).optional(),
  parts: z.array(z.unknown()).max(128).default([]),
});
const messageSchema = z.object({
  id: opaqueId, threadId: opaqueId, internalDate: z.string().regex(/^\d{13}$/),
  labelIds: z.array(z.string()).max(150).default([]), payload: z.unknown(),
});
const threadSchema = z.object({ id: opaqueId, messages: z.array(z.unknown()).max(500) });
const htmlToText = compile({ wordwrap: false, limits: { maxInputLength: 250_000, maxDepth: 60, maxChildNodes: 1_500 }, selectors: [
  ...["script", "style", "img", "svg", "head", "iframe", "object", "link", "noscript", "form", "[hidden]"].map(selector => ({ selector, format: "skip" })),
  { selector: "a", options: { ignoreHref: true } },
] });

type Header = z.infer<typeof headersSchema>[number];
type Message = z.infer<typeof messageSchema>;
export type MailAttachment = { filename: string; media_type: string; size_bytes: number };
export type ObservedMail = {
  gmail_message_id: string; rfc_message_id: string | null; in_reply_to: string[]; references: string[];
  sender: string; recipients: string[]; subject: string; body_text: string | null; provider_time: string;
  attachments: MailAttachment[]; is_sent: boolean; automated: boolean;
};

const cleanText = (value: string) => value.replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "");
const idList = (value: string) => (value.match(/<[^<>\s\x00-\x1f]{1,253}>/gu) ?? []).slice(0, 64);
const get = (headers: Header[], name: string) => headers.find(item => item.name.toLowerCase() === name)?.value ?? "";

function addresses(value: string): string[] {
  try {
    return addressParser(value, { flatten: true }).flatMap(item => typeof item.address === "string" && z.email().safeParse(item.address).success
      ? [item.address.toLowerCase()] : []).slice(0, 100);
  } catch { return []; }
}

function decodedPart(part: z.infer<typeof partSchema>): string | null {
  if (!part.body || part.body.attachmentId) return null;
  const data = part.body.data;
  if (!data) return part.body.size === 0 ? "" : null;
  if (data.length > 350_000 || !/^[A-Za-z0-9_-]+={0,2}$/.test(data)) return null;
  const contentType = get(part.headers, "content-type");
  const charset = /charset\s*=\s*"?([a-zA-Z0-9_.-]{1,40})/i.exec(contentType)?.[1] ?? "utf-8";
  try { return new TextDecoder(charset, { fatal: true }).decode(Buffer.from(data, "base64url")); }
  catch { return null; }
}

function content(input: z.infer<typeof partSchema>) {
  const plain: string[] = [];
  const html: string[] = [];
  const attachments: MailAttachment[] = [];
  const pending = [{ part: input, depth: 0 }];
  for (let visited = 0; pending.length && visited < 128; visited += 1) {
    const current = pending.pop()!;
    const { part, depth } = current;
    const type = part.mimeType.toLowerCase();
    const filename = decodeWords(part.filename ?? "").split(/[\\/]/).at(-1)?.trim();
    if (filename || /^attachment\b/i.test(get(part.headers, "content-disposition"))) {
      if (attachments.length < 50) attachments.push({ filename: cleanText(filename ?? "Attachment").replace(/\s+/g, " ").slice(0, 255),
        media_type: /^[\w.+-]+\/[\w.+-]+$/.test(type) ? type : "application/octet-stream", size_bytes: part.body?.size ?? 0 });
      continue;
    }
    if (type === "text/plain" || type === "text/html") {
      const text = decodedPart(part);
      if (text !== null) (type === "text/plain" ? plain : html).push(text);
    }
    if (depth < 12 && type.startsWith("multipart/")) {
      for (const child of [...part.parts].reverse()) {
        const next = partSchema.safeParse(child);
        if (next.success) pending.push({ part: next.data, depth: depth + 1 });
      }
    }
  }
  const fromHtml = html.length ? htmlToText(html.join("\n").slice(0, 250_000)) : null;
  const body = plain.length ? plain.join("\n\n") : fromHtml;
  return { body: body === null ? null : cleanText(body).slice(0, 100_000), attachments };
}

function normalizeMessage(message: Message): ObservedMail | null {
  if (message.labelIds.includes("DRAFT")) return null;
  const parsed = partSchema.safeParse(message.payload);
  const headers = parsed.success ? parsed.data.headers : [];
  const sender = addresses(get(headers, "from"))[0] ?? "(unknown sender)";
  const recipients = [...new Set([...addresses(get(headers, "to")), ...addresses(get(headers, "cc"))])].slice(0, 100);
  const subject = cleanText(decodeWords(get(headers, "subject"))).replace(/\n/g, " ").slice(0, 500);
  const auto = get(headers, "auto-submitted").trim().toLowerCase();
  const automated = (auto !== "" && auto !== "no") || /^(?:bulk|list|junk)\b/i.test(get(headers, "precedence"))
    || Boolean(get(headers, "list-id") || get(headers, "x-autoreply") || get(headers, "x-autorespond"))
    || /^multipart\/report\b/i.test(parsed.success ? parsed.data.mimeType : "") || get(headers, "return-path").trim() === "<>"
    || /^(?:mailer-daemon|postmaster)@/i.test(sender) || message.labelIds.includes("SPAM");
  const { body, attachments } = parsed.success ? content(parsed.data) : { body: null, attachments: [] };
  return { gmail_message_id: message.id, rfc_message_id: idList(get(headers, "message-id"))[0] ?? null,
    in_reply_to: idList(get(headers, "in-reply-to")), references: idList(get(headers, "references")),
    sender, recipients, subject, body_text: body, provider_time: new Date(Number(message.internalDate)).toISOString(),
    attachments, is_sent: message.labelIds.includes("SENT"), automated };
}

export async function readGmailThread(access: string, threadId: string): Promise<ObservedMail[]> {
  const response = await fetch(`https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(opaqueId.parse(threadId))}?format=full`, {
    headers: { Authorization: `Bearer ${access}` }, redirect: "error", signal: AbortSignal.timeout(20_000),
  });
  const thread = threadSchema.safeParse(await boundedJson(response, 12 * 1024 * 1024));
  if (!response.ok || !thread.success || thread.data.id !== threadId) throw new Error("Tracked Gmail thread is unavailable.");
  return thread.data.messages.flatMap(value => {
    const message = messageSchema.safeParse(value);
    if (!message.success || message.data.threadId !== threadId) return [];
    const observed = normalizeMessage(message.data);
    return observed ? [observed] : [];
  });
}
