import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { z } from "zod";
import { HttpError } from "../../http/errors.js";
import { createCandidateTransaction } from "../../integrations/candidate-transaction.js";
import { digest, type GoogleMailAuth } from "../../integrations/google-mail-auth.js";
import type { CandidateIdentity } from "../../middleware/candidate-auth.js";
import { provisionProfile } from "../profile/profile-repository.js";
import { consumeAttempt, readGrant, saveGrant, storeAttempt } from "./consent-repository.js";
import { resolveRefreshGrant } from "./refresh-grant.js";
import type { TokenEncryption, TokenEnvelope } from "./token-envelope.js";

const envelopeSchema = z.strictObject({
  ciphertext: z.base64(), wrappedKey: z.base64(), keyRef: z.string().min(1),
  nonce: z.base64(), authTag: z.base64(), version: z.int().positive(),
});

function encodeEnvelope(envelope: TokenEnvelope): Buffer {
  return Buffer.from(JSON.stringify({
    ...envelope,
    ciphertext: Buffer.from(envelope.ciphertext).toString("base64"),
    wrappedKey: Buffer.from(envelope.wrappedKey).toString("base64"),
    nonce: Buffer.from(envelope.nonce).toString("base64"),
    authTag: Buffer.from(envelope.authTag).toString("base64"),
  }));
}

function decodeEnvelope(bytes: Buffer): TokenEnvelope {
  const envelope = envelopeSchema.parse(JSON.parse(bytes.toString("utf8")));
  return {
    ...envelope,
    ciphertext: Buffer.from(envelope.ciphertext, "base64"),
    wrappedKey: Buffer.from(envelope.wrappedKey, "base64"),
    nonce: Buffer.from(envelope.nonce, "base64"),
    authTag: Buffer.from(envelope.authTag, "base64"),
  };
}

export function createConsentService(
  pool: Pick<Pool, "query" | "connect">, google: GoogleMailAuth, encryption: TokenEncryption,
) {
  const run = createCandidateTransaction(pool);

  return {
    async begin(candidate: CandidateIdentity) {
      const attempt = randomUUID();
      const state = randomBytes(32).toString("base64url");
      const browser = randomBytes(32).toString("base64url");
      const nonce = randomBytes(32).toString("base64url");
      const verifier = randomBytes(32).toString("base64url");
      const data = Buffer.from(verifier);
      try {
        const encrypted = await encryption.seal(data, { purpose: "google_pkce", userId: candidate.userId, recordId: attempt });
        const expires = await run(candidate, async (db) => {
          await provisionProfile(db);
          return storeAttempt(db, attempt, digest(state), digest(browser), digest(nonce), encodeEnvelope(encrypted));
        });
        return { browser, expires, url: google.authorizationUrl(state, digest(verifier).toString("base64url"), nonce) };
      } catch {
        throw new HttpError(503, "consent_unavailable", "Google consent is temporarily unavailable.");
      } finally {
        data.fill(0);
      }
    },
    async finish(input: { state: string; browser: string; code?: string; error?: string }) {
      let attempt;
      try {
        attempt = await consumeAttempt(pool, digest(input.state), digest(input.browser));
      } catch {
        throw new HttpError(503, "consent_unavailable", "Google consent is temporarily unavailable.");
      }
      if (!attempt) throw new HttpError(400, "invalid_oauth_state", "This Google consent request has expired or is invalid.");
      if (!input.code) return input.error === "access_denied" ? "cancelled" : "failed";

      const candidate = { userId: attempt.user_id };
      let mailbox;
      try {
        const verifier = await encryption.open(decodeEnvelope(attempt.verifier_ciphertext), {
          purpose: "google_pkce", userId: candidate.userId, recordId: attempt.attempt_id,
        });
        mailbox = await google.exchange(input.code, verifier.toString("utf8"), attempt.oidc_nonce_digest)
          .finally(() => verifier.fill(0));
      } catch {
        return "failed";
      }
      try {
        const prior = await run(candidate, db => readGrant(db, mailbox.subject));
        const id = prior?.id ?? randomUUID();
        const grant = await resolveRefreshGrant(encryption,
          { userId: candidate.userId, connectionId: id, subject: mailbox.subject }, mailbox.refreshToken,
          prior ? { userId: candidate.userId, connectionId: prior.id, subject: mailbox.subject,
            state: prior.state, envelope: prior.envelope } : null,
        );
        if (!grant) return "failed";
        return await run(candidate, db => saveGrant(db, id, prior?.version ?? null, mailbox, grant))
          ? "connected" : "failed";
      } catch (cause) {
        if (cause && typeof cause === "object" && "code" in cause && cause.code === "23505") return "failed";
        throw new HttpError(503, "consent_unavailable", "Google consent is temporarily unavailable.");
      }
    },
  };
}
