import type { TokenEncryption, TokenEnvelope } from "./token-envelope.js";

export interface ExistingRefreshGrant {
  userId: string;
  connectionId: string;
  subject: string;
  state: "connected" | "reauth_required" | "disconnected";
  envelope: TokenEnvelope | null;
}

export async function resolveRefreshGrant(
  encryption: TokenEncryption,
  binding: { userId: string; connectionId: string; subject: string },
  refreshToken: string | undefined,
  existing: ExistingRefreshGrant | null,
): Promise<TokenEnvelope | null> {
  if (!refreshToken) {
    if (existing?.state !== "connected" || existing.envelope === null
      || existing.userId !== binding.userId || existing.connectionId !== binding.connectionId
      || existing.subject !== binding.subject) return null;
    return existing.envelope;
  }
  const token = Buffer.from(refreshToken, "utf8");
  try {
    return await encryption.seal(token, {
      purpose: "gmail_refresh", userId: binding.userId, recordId: binding.connectionId,
    });
  } finally {
    token.fill(0);
  }
}
