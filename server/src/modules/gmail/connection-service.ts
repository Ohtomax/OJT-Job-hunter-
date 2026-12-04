import type { Pool } from "pg";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { eraseConnection, readConnection } from "./connection-repository.js";
import type { TokenEncryption } from "./token-envelope.js";

export interface GmailRevocation {
  encryption: TokenEncryption;
  revoke(token: Uint8Array): Promise<void>;
}

export function createConnectionService(pool: Pick<Pool, "connect">, revocation?: GmailRevocation) {
  const run = createCandidateTransaction(pool);
  return {
    async status(candidate: CandidateIdentity) {
      try {
        return await run(candidate, db => readConnection(db, candidate.userId));
      } catch {
        throw new HttpError(503, "connection_unavailable", "Gmail connection status is temporarily unavailable.");
      }
    },
    async disconnect(candidate: CandidateIdentity) {
      let former;
      try {
        former = await run(candidate, eraseConnection);
      } catch {
        throw new HttpError(503, "disconnect_unavailable", "Gmail could not be disconnected. Try again.");
      }
      if (!former || !revocation) return;

      let token: Buffer | undefined;
      try {
        token = await revocation.encryption.open(former.envelope, {
          purpose: "gmail_refresh", userId: candidate.userId, recordId: former.id,
        });
        await revocation.revoke(token);
      } catch {
        // The local disconnect has committed. Gmail can be revoked in Google account settings.
      } finally {
        token?.fill(0);
      }
    },
  };
}
