import type { Pool, PoolClient } from "pg";
import type { GoogleMailbox } from "../../integrations/google-mail-auth.js";
import type { TokenEnvelope } from "./token-envelope.js";

export interface ConsentAttempt {
  attempt_id: string;
  user_id: string;
  oidc_nonce_digest: Buffer;
  verifier_ciphertext: Buffer;
}

export async function storeAttempt(
  db: PoolClient, id: string, state: Buffer, browser: Buffer, nonce: Buffer, verifier: Buffer,
): Promise<Date> {
  const { rows } = await db.query<{ expires_at: Date }>(
    "select app.begin_google_consent($1, $2, $3, $4, $5) as expires_at",
    [id, state, browser, nonce, verifier],
  );
  if (!rows[0]?.expires_at) throw new Error("Google consent attempt was not persisted.");
  return rows[0].expires_at;
}

export async function consumeAttempt(db: Pick<Pool, "query">, state: Buffer, browser: Buffer) {
  const { rows } = await db.query<ConsentAttempt>("select * from app.consume_google_consent($1, $2)", [state, browser]);
  return rows[0] ?? null;
}

export async function readGrant(db: PoolClient, subject: string) {
  const { rows } = await db.query<{
    id: string; version: string; state: "connected" | "reauth_required" | "disconnected";
    token_ciphertext: Buffer | null; wrapped_key: Buffer | null; kms_key_ref: string | null;
    nonce: Buffer | null; auth_tag: Buffer | null; crypto_version: number | null;
  }>("select * from app.read_google_grant($1)", [subject]);
  const row = rows[0];
  if (!row) return null;
  const { token_ciphertext, wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version } = row;
  const envelope: TokenEnvelope | null = token_ciphertext && wrapped_key && kms_key_ref && nonce && auth_tag && crypto_version
    ? { ciphertext: token_ciphertext, wrappedKey: wrapped_key, keyRef: kms_key_ref, nonce, authTag: auth_tag, version: crypto_version }
    : null;
  return { id: row.id, version: row.version, state: row.state, envelope };
}

export async function saveGrant(
  db: PoolClient, id: string, version: string | null, mailbox: GoogleMailbox, envelope: TokenEnvelope,
) {
  const { rows } = await db.query<{ connected: boolean }>(
    "select app.save_google_grant($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::smallint) as connected",
    [id, version, mailbox.subject, mailbox.address, mailbox.scopes, Buffer.from(envelope.ciphertext),
      Buffer.from(envelope.wrappedKey), envelope.keyRef, Buffer.from(envelope.nonce), Buffer.from(envelope.authTag),
      envelope.version],
  );
  return rows[0]?.connected === true;
}
