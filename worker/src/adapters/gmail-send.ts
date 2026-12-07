import { createHash } from "node:crypto";
import { applicationFileLimits } from "@ojt-job-hunter/domain";
import { z } from "zod";
import { boundedJson, createMailboxAccess } from "./gmail-mailbox.js";

const receipt = z.object({ id: z.string().regex(/^[\x21-\x7e]{1,255}$/), threadId: z.string().regex(/^[\x21-\x7e]{1,255}$/) });
const upstreamError = z.object({ error: z.object({ code: z.int(), errors: z.array(z.object({ reason: z.string() })).max(10) }) });
export type SendOutcome =
  | { kind: "accepted"; messageId: string; threadId: string }
  | { kind: "nonaccepted"; reason: "gmail_auth_rejected" | "gmail_rate_limited" | "gmail_bad_request"; retrySeconds: number | null }
  | { kind: "unknown" };

function retrySeconds(header: string | null): number {
  const seconds = /^\d{1,8}$/.test(header ?? "") ? Number(header) : Math.ceil((Date.parse(header ?? "") - Date.now()) / 1000);
  return Number.isFinite(seconds) ? Math.min(86_400, Math.max(60, seconds)) : 60;
}

export function createGmailTransport(credentials: { clientId: string; clientSecret: string }) {
  return {
    access: createMailboxAccess(credentials, "https://www.googleapis.com/auth/gmail.send"),

    async send(access: string, message: Buffer): Promise<SendOutcome> {
      const body = JSON.stringify({ raw: message.toString("base64url") });
      if (message.length > applicationFileLimits.mimeBytes || Buffer.byteLength(body) > applicationFileLimits.gmailRequestBytes) {
        return { kind: "nonaccepted", reason: "gmail_bad_request", retrySeconds: null };
      }
      try {
        const response = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/messages/send", {
          method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000),
          headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" },
          body,
        });
        const responseBody = await boundedJson(response);
        if (response.ok) {
          const result = receipt.safeParse(responseBody);
          return result.success ? { kind: "accepted", messageId: result.data.id, threadId: result.data.threadId } : { kind: "unknown" };
        }
        const error = upstreamError.safeParse(responseBody);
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
