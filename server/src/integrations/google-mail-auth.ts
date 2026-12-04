import { createHash, timingSafeEqual } from "node:crypto";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

const scopes = ["openid", "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly"];
const exchangeSchema = z.object({
  access_token: z.string().min(1), refresh_token: z.string().min(1).optional(),
  id_token: z.string().min(1), scope: z.string(), token_type: z.string(),
});
const profileSchema = z.object({ emailAddress: z.email() });

export function digest(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

export interface GoogleMailbox {
  subject: string;
  address: string;
  scopes: string[];
  refreshToken?: string;
}

export interface GoogleMailAuth {
  authorizationUrl(state: string, challenge: string, nonce: string): string;
  exchange(code: string, verifier: string, nonceHash: Uint8Array): Promise<GoogleMailbox>;
}

export async function revokeGoogleGrant(token: Uint8Array): Promise<void> {
  const response = await fetch("https://oauth2.googleapis.com/revoke", {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(4_000),
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ token: Buffer.from(token.buffer, token.byteOffset, token.byteLength).toString("utf8") }),
  });
  if (!response.ok) throw new Error("Google grant revocation did not complete.");
}

export function createGoogleMailAuth(options: {
  clientId: string; clientSecret: string; redirectUri: string;
}): GoogleMailAuth {
  const jwks = createRemoteJWKSet(new URL("https://www.googleapis.com/oauth2/v3/certs"), {
    timeoutDuration: 5_000,
  });
  return {
    authorizationUrl(state, challenge, nonce) {
      const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
      url.search = new URLSearchParams({
        client_id: options.clientId, redirect_uri: options.redirectUri, response_type: "code",
        access_type: "offline", prompt: "consent", scope: scopes.join(" "),
        code_challenge: challenge, code_challenge_method: "S256", state, nonce,
      }).toString();
      return url.href;
    },
    async exchange(code, verifier, nonceHash) {
      const tokenResponse = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(5_000),
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code, code_verifier: verifier, grant_type: "authorization_code",
          client_id: options.clientId, client_secret: options.clientSecret, redirect_uri: options.redirectUri,
        }),
      });
      if (!tokenResponse.ok) throw new Error("Google token exchange failed.");
      const token = exchangeSchema.parse(await tokenResponse.json());
      const granted = [...new Set(token.scope.trim().split(/\s+/))];
      if (token.token_type.toLowerCase() !== "bearer" || granted.length !== scopes.length
        || scopes.some(scope => !granted.includes(scope))) throw new Error("Google did not grant the required permissions.");

      const { payload } = await jwtVerify(token.id_token, jwks, {
        algorithms: ["RS256"], audience: options.clientId,
        issuer: ["https://accounts.google.com", "accounts.google.com"],
        requiredClaims: ["sub", "exp", "iat", "nonce"],
      });
      if (typeof payload.nonce !== "string" || !timingSafeEqual(digest(payload.nonce), nonceHash)
        || typeof payload.sub !== "string" || !/^[\x21-\x7e]{1,255}$/.test(payload.sub)
        || (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp !== options.clientId)
        || (payload.azp !== undefined && payload.azp !== options.clientId)) {
        throw new Error("Google account identity could not be verified.");
      }
      const profileResponse = await fetch("https://gmail.googleapis.com/gmail/v1/users/me/profile", {
        headers: { Authorization: `Bearer ${token.access_token}` },
        redirect: "error", signal: AbortSignal.timeout(5_000),
      });
      if (!profileResponse.ok) throw new Error("Gmail mailbox could not be verified.");
      const profile = profileSchema.parse(await profileResponse.json());
      return { subject: payload.sub, address: profile.emailAddress.toLowerCase(), scopes: granted, refreshToken: token.refresh_token };
    },
  };
}
