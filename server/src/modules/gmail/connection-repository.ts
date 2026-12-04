import type { PoolClient } from "pg";
import type { TokenEnvelope } from "./token-envelope.js";

export interface ActiveConnection {
  status: "connected" | "reauth_required" | "disconnected";
  mailbox_email: string | null;
  connected_at: Date | null;
  last_sync_at: Date | null;
}

export async function readConnection(db: PoolClient, userId: string): Promise<ActiveConnection> {
  const { rows } = await db.query<ActiveConnection>(
    `select state as status, mailbox_email, connected_at, last_sync_at
     from app.gmail_connections where user_id = $1 and state <> 'disconnected'`,
    [userId],
  );
  return rows[0] ?? { status: "disconnected", mailbox_email: null, connected_at: null, last_sync_at: null };
}

export async function eraseConnection(db: PoolClient): Promise<{ id: string; envelope: TokenEnvelope } | null> {
  const { rows } = await db.query<{
    id: string; token_ciphertext: Buffer | null; wrapped_key: Buffer | null; kms_key_ref: string | null;
    nonce: Buffer | null; auth_tag: Buffer | null; crypto_version: number | null;
  }>("select * from app.disconnect_google_grant()");
  const row = rows[0];
  if (!row) return null;
  const { token_ciphertext, wrapped_key, kms_key_ref, nonce, auth_tag, crypto_version } = row;
  if (!token_ciphertext || !wrapped_key || !kms_key_ref || !nonce || !auth_tag || !crypto_version) return null;
  return {
    id: row.id,
    envelope: { ciphertext: token_ciphertext, wrappedKey: wrapped_key, keyRef: kms_key_ref, nonce,
      authTag: auth_tag, version: crypto_version },
  };
}
