import { createHash } from "node:crypto";
import { applicationFileLimits } from "@ojt-job-hunter/domain";
import PostalMime from "postal-mime";
import { z } from "zod";
import { attachmentAsciiName, maxApplicationFiles, type Artifact } from "./application-message.js";
import { boundedJson } from "./gmail-mailbox.js";

const endpoint = "https://gmail.googleapis.com/gmail/v1/users/me/messages";
const opaqueId = z.string().regex(/^[\x21-\x7e]{1,255}$/);
const candidate = z.object({ id: opaqueId, threadId: opaqueId });
const searchResult = z.object({ messages: z.array(candidate).max(2).default([]), nextPageToken: z.string().optional() });
const rawMessage = candidate.extend({ internalDate: z.string().regex(/^\d{13}$/), labelIds: z.array(z.string()).max(100),
  raw: z.string().min(1).max(applicationFileLimits.gmailRequestBytes).regex(/^[A-Za-z0-9_-]+={0,2}$/) });

export type SentEvidence = {
  message_id: string; sender: string; recipient: string; subject: string; body: string;
  handoff_at: string; artifacts: Artifact[];
};
export type ReconciliationResult =
  | { result: "verified"; messageId: string; threadId: string; acceptedAt: Date }
  | { result: "sent_not_found" | "sent_conflict" | "sent_search_unavailable" };

const comparableText = (text: string) => text.replace(/\r\n/g, "\n").replace(/\n$/, "");

async function matchesEvidence(raw: string, expected: SentEvidence): Promise<boolean> {
  try {
    const parsed = await PostalMime.parse(Buffer.from(raw, "base64url"), {
      maxHeadersSize: 64 * 1024, maxNestingDepth: 8, maxPartCount: maxApplicationFiles + 2, maxRfc822NestingDepth: 0,
    });
    const recipients = parsed.to ?? [];
    if (parsed.messageId !== expected.message_id || parsed.from?.address?.toLowerCase() !== expected.sender.toLowerCase()
      || recipients.length !== 1 || !("address" in recipients[0]) || recipients[0].address?.toLowerCase() !== expected.recipient.toLowerCase()
      || parsed.cc?.length || parsed.bcc?.length || parsed.html?.trim() || parsed.subject !== expected.subject
      || typeof parsed.text !== "string" || comparableText(parsed.text) !== comparableText(expected.body)
      || parsed.attachments.length !== expected.artifacts.length) return false;
    return parsed.attachments.every((file, index) => {
      const intended = expected.artifacts[index];
      return file.content instanceof ArrayBuffer && file.mimeType === intended.media_type
        && (file.filename === intended.filename || file.filename === attachmentAsciiName(intended.filename))
        && file.content.byteLength === intended.size_bytes
        && createHash("sha256").update(new Uint8Array(file.content)).digest("hex") === intended.sha256;
    });
  } catch { return false; }
}

export async function searchSentApplication(access: string, expected: SentEvidence): Promise<ReconciliationResult> {
  if (!/^<ojt-[0-9a-f-]{36}@applications\.ojt-job-hunter\.invalid>$/.test(expected.message_id)) return { result: "sent_conflict" };
  const search = new URL(endpoint);
  search.searchParams.set("q", `rfc822msgid:${expected.message_id}`);
  search.searchParams.append("labelIds", "SENT");
  search.searchParams.set("maxResults", "2");
  const config: RequestInit = { headers: { Authorization: `Bearer ${access}` }, redirect: "error" };
  const response = await fetch(search, { ...config, signal: AbortSignal.timeout(10_000) });
  const found = searchResult.safeParse(await boundedJson(response));
  if (!response.ok || !found.success) return { result: "sent_search_unavailable" };
  if (found.data.nextPageToken || found.data.messages.length > 1) return { result: "sent_conflict" };
  const hit = found.data.messages[0];
  if (!hit) return { result: "sent_not_found" };
  const detail = await fetch(`${endpoint}/${encodeURIComponent(hit.id)}?format=raw`, { ...config, signal: AbortSignal.timeout(20_000) });
  const message = rawMessage.safeParse(await boundedJson(detail, applicationFileLimits.gmailRequestBytes + 1024 * 1024));
  if (!detail.ok || !message.success) return { result: "sent_search_unavailable" };
  const gmail = message.data;
  const acceptedAt = new Date(Number(gmail.internalDate));
  if (gmail.id !== hit.id || gmail.threadId !== hit.threadId || !gmail.labelIds.includes("SENT")
    || gmail.labelIds.includes("TRASH") || gmail.labelIds.includes("SPAM")
    || acceptedAt.getTime() < Date.parse(expected.handoff_at) - 120_000 || acceptedAt.getTime() > Date.now() + 300_000
    || !await matchesEvidence(gmail.raw, expected)) return { result: "sent_conflict" };
  return { result: "verified", messageId: gmail.id, threadId: gmail.threadId, acceptedAt };
}
