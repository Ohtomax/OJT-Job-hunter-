import { createHash } from "node:crypto";
import PostalMime from "postal-mime";
import { jobAlertChannels } from "@ojt-job-hunter/server/source-catalog";
import { type AlertEnvelope, publishAlert } from "./alert-spool.js";
import { jobMailFragment } from "./job-alert.js";

export const maxMailSize = 1024 * 1024;
type Channel = typeof jobAlertChannels[number];

// Trust only deliveries from the configured Gmail rule. This is a check on
// Gmail's own delivery trace, not a general-purpose verifier for uploaded mail.
export async function mailEnvelope(channel: Channel, raw: Buffer, now = Date.now()): Promise<AlertEnvelope | null> {
  if (!raw.length || raw.length > maxMailSize) return null;
  const mail = await PostalMime.parse(raw, {
    maxHeadersSize: 65536, maxNestingDepth: 6, maxPartCount: 12, maxRfc822NestingDepth: 0,
  });
  const values = (key: string) => mail.headers.filter(header => header.key === key).map(header => header.value);
  const auth = values("authentication-results");
  const trace = values("received").find(value => /\bby\s+mx\.google\.com\s+with\s+ESMTPS?\b/i.test(value));
  const received = Date.parse(trace?.split(";").at(-1) ?? "");
  if (!Number.isFinite(received) || received < now - 86400000 || received > now + 60000
    || auth.length !== 1 || !/^mx\.google\.com\s*;/i.test(auth[0]) || mail.attachments.length
    || values("from").length !== 1 || values("message-id").length !== 1 || !mail.messageId
    || mail.from?.address?.toLowerCase() !== channel.sender) return null;
  const domain = channel.sender.split("@")[1];
  const checks = auth[0].toLowerCase().split(";").map(value => value.trim());
  const dmarc = checks.filter(check => check.startsWith("dmarc="));
  if (dmarc.length !== 1 || !/^dmarc=pass\s/.test(dmarc[0])
      || dmarc[0].match(/\bheader\.from=([^\s;]+)/)?.[1] !== domain) return null;
  const fragment = jobMailFragment(channel.platform, mail.html ?? "", mail.text ?? "");
  return { version: 1, source: channel.id, received_at: new Date(received).toISOString(),
    delivery_id: createHash("sha256").update(mail.messageId).digest("hex"),
    provenance: { rule: channel.id, authenticated_sender: channel.sender, template: "job_mail_v1" },
    format: "text", content: fragment };
}

export async function deliverJobMail(root: string, port: number, rule: string, input: AsyncIterable<Buffer>) {
  const channel = jobAlertChannels.find(item => item.id === rule);
  if (!channel || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  const url = "http://127.0.0.1:" + port + "/api/v1/discovery/job-alerts";
  const result = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(3000) });
  if (!result.ok) return false;
  const gate = await result.json() as { configured: boolean; active: string[] };
  if (gate.configured !== true || !Array.isArray(gate.active) || !gate.active.includes(rule)) return false;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of input) {
    if ((size += chunk.length) > maxMailSize) return false;
    chunks.push(chunk);
  }
  const envelope = await mailEnvelope(channel, Buffer.concat(chunks));
  if (!envelope) return false;
  await publishAlert(root, envelope);
  return true;
}
