import { createHash } from "node:crypto";
import { z } from "zod";

const tokenResponse = z.object({ access_token: z.string().min(1).max(16_384), token_type: z.string(), scope: z.string().optional() });
const receipt = z.object({ id: z.string().regex(/^[\x21-\x7e]{1,255}$/), threadId: z.string().regex(/^[\x21-\x7e]{1,255}$/) });
const upstreamError = z.object({ error: z.object({ code: z.int(), errors: z.array(z.object({ reason: z.string() })).max(10) }) });
const oauthError = z.object({ error: z.string() });
const profile = z.object({ emailAddress: z.email() });
const sendScope = "https://www.googleapis.com/auth/gmail.send";

export type SendOutcome =
  | { kind: "accepted"; messageId: string; threadId: string }
  | { kind: "nonaccepted"; reason: "gmail_auth_rejected" | "gmail_rate_limited" | "gmail_bad_request"; retrySeconds: number | null }
  | { kind: "unknown" };

export class GmailReauthorization extends Error {}

async function boundedJson(response: Response): Promise<unknown> {
  const stream = response.body?.getReader();
  if (!stream) return null;
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const segment = await stream.read();
      if (segment.done) break;
      total += segment.value.length;
      if (total > 64 * 1024) return null;
      parts.push(segment.value);
    }
    return JSON.parse(Buffer.concat(parts, total).toString("utf8")) as unknown;
  } catch { return null; }
  finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

function retrySeconds(header: string | null): number {
  const seconds = /^\d{1,8}$/.test(header ?? "") ? Number(header) : Math.ceil((Date.parse(header ?? "") - Date.now()) / 1000);
  return Number.isFinite(seconds) ? Math.min(86_400, Math.max(60, seconds)) : 60;
}

export function createGmailTransport(credentials: { clientId: string; clientSecret: string }) {
  return {
    async access(refresh: Uint8Array, expectedMailbox: string): Promise<string> {
      const response = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(8_000),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", client_id: credentials.clientId,
          client_secret: credentials.clientSecret, refresh_token: Buffer.from(refresh.buffer, refresh.byteOffset, refresh.byteLength).toString("utf8") }),
      });
      const body = await boundedJson(response);
      if (!response.ok) {
        const parsed = oauthError.safeParse(body);
        if (response.status === 400 && parsed.success && parsed.data.error === "invalid_grant") throw new GmailReauthorization();
        throw new Error("The Gmail access request is unavailable.");
      }
      const token = tokenResponse.parse(body);
      if (token.token_type.toLowerCase() !== "bearer" || (token.scope && !token.scope.split(/\s+/).includes(sendScope))) {
        throw new GmailReauthorization();
      }
      const profileResponse = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
        headers: { Authorization: `Bearer ${token.access_token}` }, redirect: "error", signal: AbortSignal.timeout(6_000),
      });
      if (!profileResponse.ok) {
        await profileResponse.body?.cancel();
        if (profileResponse.status === 401) throw new GmailReauthorization();
        throw new Error("The Gmail mailbox check is unavailable.");
      }
      const mailbox = profile.parse(await boundedJson(profileResponse));
      if (mailbox.emailAddress.toLowerCase() !== expectedMailbox.toLowerCase()) throw new GmailReauthorization();
      return token.access_token;
    },

    async send(access: string, message: Buffer): Promise<SendOutcome> {
      try {
        const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
          headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          body: JSON.stringify({ raw: message.toString("base64url") }),
        });
        const body = await boundedJson(response);
        if (response.ok) {
          const result = receipt.safeParse(body);
          return result.success ? { kind: "accepted", messageId: result.data.id, threadId: result.data.threadId } : { kind: "unknown" };
        }
        const error = upstreamError.safeParse(body);
        if (!error.success || response.status !== error.data.error.code || !error.data.error.errors.length) return { kind: "unknown" };
        const reasons = error.data.error.errors.map(item => item.reason);
        if (response.status === 400 && reasons.every(reason => reason === "badRequest")) {
          return { kind: "nonaccepted", reason: "gmail_bad_request", retrySeconds: null };
        }
        if (response.status === 401 && reasons.every(reason => reason === "authError" || reason === "required")) {
          return { kind: "nonaccepted", reason: "gmail_auth_rejected", retrySeconds: null };
        }
        if ([403, 429].includes(response.status) && reasons.every(reason => ["rateLimitExceeded", "userRateLimitExceeded", "dailyLimitExceeded"].includes(reason))) {
          return { kind: "nonaccepted", reason: "gmail_rate_limited", retrySeconds: retrySeconds(response.headers.get("Retry-After")) };
        }
        return { kind: "unknown" };
      } catch { return { kind: "unknown" }; }
    },
  };
}

export function createFixtureGmail() {
  return {
    async send(_access: string, message: Buffer): Promise<SendOutcome> {
      const hash = createHash("sha256").update(message).digest("hex");
      return { kind: "accepted", messageId: `fixture-message-${hash}`, threadId: `fixture-thread-${hash}` };
    },
  };
}
