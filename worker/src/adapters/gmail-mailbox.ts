import { z } from "zod";

const tokenResponse = z.object({ access_token: z.string().min(1).max(16_384), token_type: z.string(), scope: z.string().optional() });
const oauthError = z.object({ error: z.string() });
const profile = z.object({ emailAddress: z.email() });

export class GmailReauthorization extends Error {}

export async function boundedJson(response: Response, limit = 64 * 1024): Promise<unknown> {
  const stream = response.body?.getReader();
  if (!stream) return null;
  const parts: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const segment = await stream.read();
      if (segment.done) break;
      total += segment.value.length;
      if (total > limit) return null;
      parts.push(segment.value);
    }
    return JSON.parse(Buffer.concat(parts, total).toString("utf8")) as unknown;
  } catch { return null; }
  finally {
    await stream.cancel().catch(() => {});
    stream.releaseLock();
  }
}

export function createMailboxAccess(credentials: { clientId: string; clientSecret: string }, requiredScope: string) {
  return async function access(refresh: Uint8Array, expectedMailbox: string): Promise<string> {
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
    if (token.token_type.toLowerCase() !== "bearer" || (token.scope && !token.scope.split(/\s+/).includes(requiredScope))) {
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
  };
}
