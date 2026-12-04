import type { TokenEncryption } from "@ojt-job-hunter/server/token-envelope";
import { GmailReauthorization } from "../adapters/gmail-mailbox.js";
import type { leaseTransaction } from "./lease-transaction.js";

export interface MailboxAccess {
  encryption: TokenEncryption;
  exchange(refresh: Uint8Array, expectedMailbox: string): Promise<string>;
}

interface EncryptedGrant {
  token_ciphertext: Buffer;
  wrapped_key: Buffer;
  kms_key_ref: string;
  nonce: Buffer;
  auth_tag: Buffer;
  crypto_version: number;
}

export async function exchangeLeasedMailbox(run: ReturnType<typeof leaseTransaction>, access: MailboxAccess, mailbox: {
  userId: string; connectionId: string; version: string; address: string;
}): Promise<string> {
  const grant = await run(async db => (await db.query<EncryptedGrant>(`select token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version
    from app.gmail_connections where user_id=$1 and id=$2 and version=$3 and state='connected'`,
  [mailbox.userId, mailbox.connectionId, mailbox.version])).rows[0]);
  if (!grant) throw new GmailReauthorization();
  const refresh = await access.encryption.open({ ciphertext: grant.token_ciphertext, wrappedKey: grant.wrapped_key,
    keyRef: grant.kms_key_ref, nonce: grant.nonce, authTag: grant.auth_tag, version: grant.crypto_version },
  { userId: mailbox.userId, recordId: mailbox.connectionId, purpose: "gmail_refresh" });
  try { return await access.exchange(refresh, mailbox.address); }
  finally { refresh.fill(0); }
}
