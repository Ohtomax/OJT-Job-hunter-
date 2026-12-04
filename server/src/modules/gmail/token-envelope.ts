import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DataKeys, KeyContext, WrappedDataKey } from "../../integrations/kms-data-keys.js";

export interface EnvelopeBinding {
  purpose: "gmail_refresh" | "google_pkce";
  userId: string;
  recordId: string;
}

export interface TokenEnvelope extends WrappedDataKey {
  ciphertext: Uint8Array;
  nonce: Uint8Array;
  authTag: Uint8Array;
  version: number;
}

function contextFor(binding: EnvelopeBinding, version: number): KeyContext {
  return { purpose: binding.purpose, candidate: binding.userId, record: binding.recordId, version: String(version) };
}

const algorithm = "aes-256-gcm";
const currentVersion = 1;

export function createTokenEncryption(keys: DataKeys, keyRef: string) {
  return {
    async seal(data: Uint8Array, binding: EnvelopeBinding): Promise<TokenEnvelope> {
      const version = currentVersion;
      const context = contextFor(binding, version);
      const { plaintext, wrappedKey, keyRef: resolvedKey } = await keys.generate(keyRef, context);
      try {
        const nonce = randomBytes(12);
        const cipher = createCipheriv(algorithm, plaintext, nonce);
        cipher.setAAD(Buffer.from(JSON.stringify(context)));
        const ciphertext = Buffer.concat([cipher.update(data), cipher.final()]);
        return { ciphertext, nonce, authTag: cipher.getAuthTag(), version, wrappedKey, keyRef: resolvedKey };
      } finally {
        plaintext.fill(0);
      }
    },
    async open(envelope: TokenEnvelope, binding: EnvelopeBinding): Promise<Buffer> {
      if (envelope.version !== currentVersion) throw new Error("The token envelope version is unsupported.");
      const context = contextFor(binding, envelope.version);
      const dataKey = await keys.unwrap(envelope, context);
      let partial: Buffer | undefined;
      try {
        const decipher = createDecipheriv(algorithm, dataKey, envelope.nonce, { authTagLength: 16 });
        decipher.setAAD(Buffer.from(JSON.stringify(context)));
        decipher.setAuthTag(envelope.authTag);
        partial = decipher.update(envelope.ciphertext);
        return Buffer.concat([partial, decipher.final()]);
      } finally {
        dataKey.fill(0);
        partial?.fill(0);
      }
    },
    async rotate(envelope: TokenEnvelope, binding: EnvelopeBinding, target: string): Promise<TokenEnvelope> {
      if (envelope.version !== currentVersion) throw new Error("The token envelope version is unsupported.");
      const wrapped = await keys.rewrap(envelope, target, contextFor(binding, envelope.version));
      return { ...envelope, ...wrapped };
    },
  };
}

export type TokenEncryption = ReturnType<typeof createTokenEncryption>;
