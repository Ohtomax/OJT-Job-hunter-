import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, opendir, realpath, rename, unlink, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { SourcePolicy } from "@ojt-job-hunter/server/source-catalog";

const maxBytes = 256 * 1024;
const maxPending = 100;
const oneDay = 24 * 60 * 60 * 1_000;
const workspace = fileURLToPath(new URL("../../../", import.meta.url)).replace(/\/$/, "");
const fileName = /^([a-f\d]{64})\.json$/;
const envelopeSchema = z.strictObject({
  version: z.literal(1),
  source: z.string().regex(/^[a-z0-9_-]{1,50}$/),
  delivery_id: z.string().trim().min(1).max(512),
  received_at: z.iso.datetime({ offset: true }),
  provenance: z.strictObject({
    rule: z.string().max(50),
    authenticated_sender: z.email().max(254).transform(value => value.toLowerCase()),
    template: z.string().max(50),
  }),
  content: z.string().min(1).max(maxBytes),
  format: z.enum(["text", "html"]),
});
export type AlertEnvelope = z.infer<typeof envelopeSchema>;
export type AlertDelivery = {
  fingerprint: string;
  envelope: AlertEnvelope | null;
  rejected: "alert_expired" | "alert_invalid" | "alert_sender_mismatch" | null;
  acknowledge: () => Promise<void>;
};

export function fingerprintAlert(source: string, delivery: string) {
  return createHash("sha256").update(JSON.stringify([source, delivery])).digest("hex");
}

async function privateDirectory(path: string) {
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077) || (await realpath(path)) !== path) {
    throw new Error("Alert intake requires a private owner-only directory.");
  }
}

export async function checkAlertRoot(root: string) {
  if (!isAbsolute(root) || resolve(root) !== root || root === workspace || root.startsWith(workspace + sep)) {
    throw new Error("Alert intake requires a registered channel outside the workspace.");
  }
  await privateDirectory(root);
}

export async function publishAlert(root: string, value: AlertEnvelope) {
  const envelope = envelopeSchema.parse(value);
  const bytes = Buffer.from(JSON.stringify(envelope));
  if (bytes.length > maxBytes) throw new Error("Notification exceeds the intake limit.");
  await checkAlertRoot(root);
  const folder = join(root, envelope.source);
  await mkdir(folder, { mode: 0o700 }).catch(error => { if (error.code !== "EEXIST") throw error; });
  await privateDirectory(folder);
  let count = 0;
  for await (const entry of await opendir(folder)) {
    if (fileName.test(entry.name) && ++count >= maxPending) throw new Error("Notification intake is full.");
  }
  const temporary = join(folder, randomUUID() + ".tmp");
  const path = join(folder, fingerprintAlert(envelope.source, envelope.delivery_id) + ".json");
  await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" });
  try { await rename(temporary, path); }
  catch (error) { await unlink(temporary); throw error; }
}

export async function readAlertSpool(root: string, policy: SourcePolicy, now = Date.now()) {
  if (policy.method !== "alert" || !policy.alert_channel) throw new Error("A registered alert channel is required.");
  await checkAlertRoot(root);
  const folder = join(root, policy.id);
  try {
    await privateDirectory(folder);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { deliveries: [], overflow: false };
    throw error;
  }
  const queue: [string, string][] = [];
  const directory = await opendir(folder);
  let overflow = false;
  let visited = 0;
  for await (const file of directory) {
    const match = fileName.exec(file.name);
    if (visited++ >= maxPending * 2 || queue.length === maxPending) {
      overflow = true;
      break;
    }
    if (!match || !file.isFile()) continue;
    queue.push([file.name, match[1]]);
  }
  const deliveries: AlertDelivery[] = [];
  for (const [name, fingerprint] of queue) {
    const delivery = await readDelivery(join(folder, name), fingerprint, policy, now);
    if (delivery) deliveries.push(delivery);
  }
  return { deliveries, overflow };
}

async function readDelivery(path: string, fingerprint: string, policy: SourcePolicy, now: number): Promise<AlertDelivery | null> {
  let handle;
  try {
    handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (error instanceof Error && "code" in error && ["ELOOP", "ENOENT"].includes(String(error.code))) return null;
    throw error;
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o077)) return null;
    const acknowledge = async () => {
      const current = await lstat(path).catch(error => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (current?.dev === stat.dev && current.ino === stat.ino) {
        await unlink(path).catch(error => { if (error.code !== "ENOENT") throw error; });
      }
    };
    const reject = (rejected: AlertDelivery["rejected"]) => ({ fingerprint, envelope: null, rejected, acknowledge });
    if (stat.mtimeMs < now - oneDay) return reject("alert_expired");
    if (stat.size > maxBytes || stat.size < 1) return reject("alert_invalid");
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const afterRead = await handle.stat();
    if (afterRead.mtimeMs !== stat.mtimeMs || bytesRead !== stat.size) return null;
    let contents: unknown;
    try {
      contents = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(buffer.subarray(0, bytesRead)));
    } catch {
      return reject("alert_invalid");
    }
    const decoded = envelopeSchema.safeParse(contents);
    if (!decoded.success || decoded.data.source !== policy.id
        || fingerprintAlert(decoded.data.source, decoded.data.delivery_id) !== fingerprint) {
      return reject("alert_invalid");
    }
    const envelope = decoded.data;
    const channel = policy.alert_channel!;
    if (channel.rule !== envelope.provenance.rule || channel.sender !== envelope.provenance.authenticated_sender
        || channel.template !== envelope.provenance.template) return reject("alert_sender_mismatch");
    const received = Date.parse(envelope.received_at);
    if (received > now + 60_000) return reject("alert_invalid");
    if (received < now - Math.min(oneDay, policy.retention_days * oneDay)) return reject("alert_expired");
    return { fingerprint, envelope, rejected: null, acknowledge };
  } finally {
    await handle.close();
  }
}
