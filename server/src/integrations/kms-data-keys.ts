import { DecryptCommand, GenerateDataKeyCommand, ReEncryptCommand, type KMSClient } from "@aws-sdk/client-kms";

export type KeyContext = Record<string, string>;

export interface WrappedDataKey {
  wrappedKey: Uint8Array;
  keyRef: string;
}

export interface DataKeys {
  generate(keyRef: string, context: KeyContext): Promise<WrappedDataKey & { plaintext: Uint8Array }>;
  unwrap(key: WrappedDataKey, context: KeyContext): Promise<Uint8Array>;
  rewrap(key: WrappedDataKey, target: string, context: KeyContext): Promise<WrappedDataKey>;
}

export function createKmsDataKeys(kms: KMSClient): DataKeys {
  return {
    async generate(keyRef, context) {
      const result = await kms.send(new GenerateDataKeyCommand({
        KeyId: keyRef, KeySpec: "AES_256", EncryptionContext: context,
      }));
      if (result.Plaintext?.length !== 32 || !result.CiphertextBlob || !result.KeyId) {
        result.Plaintext?.fill(0);
        throw new Error("The token data key is unavailable.");
      }
      return { plaintext: result.Plaintext, wrappedKey: result.CiphertextBlob, keyRef: result.KeyId };
    },
    async unwrap(key, context) {
      const result = await kms.send(new DecryptCommand({
        KeyId: key.keyRef, CiphertextBlob: key.wrappedKey, EncryptionContext: context,
      }));
      if (result.Plaintext?.length !== 32) {
        result.Plaintext?.fill(0);
        throw new Error("The token data key is unavailable.");
      }
      return result.Plaintext;
    },
    async rewrap(key, target, context) {
      const result = await kms.send(new ReEncryptCommand({
        SourceKeyId: key.keyRef, CiphertextBlob: key.wrappedKey, SourceEncryptionContext: context,
        DestinationKeyId: target, DestinationEncryptionContext: context,
      }));
      if (!result.CiphertextBlob || !result.KeyId) throw new Error("The token data key could not be rotated.");
      return { wrappedKey: result.CiphertextBlob, keyRef: result.KeyId };
    },
  };
}
