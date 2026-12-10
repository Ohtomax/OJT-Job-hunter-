import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import type { DataKeys, KeyContext, WrappedDataKey } from "./kms-data-keys.js";

export function createLocalDataKeys(keys: ReadonlyMap<string, Buffer>): DataKeys {
  function keyFor(reference: string) {
    const key = keys.get(reference);
    if (key?.length !== 32) throw new Error("The local credential key is unavailable.");
    return key;
  }

  function aad(reference: string, context: KeyContext) {
    return Buffer.from(JSON.stringify([reference, context]));
  }

  function wrap(plaintext: Uint8Array, keyRef: string, context: KeyContext): WrappedDataKey {
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", keyFor(keyRef), nonce);
    cipher.setAAD(aad(keyRef, context));
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    return { keyRef, wrappedKey: Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]) };
  }

  function unwrap({ keyRef, wrappedKey }: WrappedDataKey, context: KeyContext) {
    if (wrappedKey.length !== 60) throw new Error("The wrapped key is invalid.");
    const decipher = createDecipheriv("aes-256-gcm", keyFor(keyRef), wrappedKey.subarray(0, 12));
    decipher.setAAD(aad(keyRef, context));
    decipher.setAuthTag(wrappedKey.subarray(12, 28));
    const plaintext = decipher.update(wrappedKey.subarray(28));
    try {
      decipher.final();
      return Buffer.from(plaintext);
    } finally {
      plaintext.fill(0);
    }
  }

  return {
    async generate(keyRef, context) {
      const plaintext = randomBytes(32);
      try {
        return { ...wrap(plaintext, keyRef, context), plaintext };
      } catch (error) {
        plaintext.fill(0);
        throw error;
      }
    },
    async unwrap(key, context) { return unwrap(key, context); },
    async rewrap(key, target, context) {
      const plaintext = unwrap(key, context);
      try {
        return wrap(plaintext, target, context);
      } finally {
        plaintext.fill(0);
      }
    },
  };
}
