import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { createLocalDataKeys } from "../dist/integrations/local-data-keys.js";
import { createTokenEncryption } from "../dist/modules/gmail/token-envelope.js";

test("local Gmail keys bind an envelope, reject tampering and rotate without changing its ciphertext", async () => {
  const old = randomBytes(32);
  const replacement = randomBytes(32);
  const encryption = createTokenEncryption(createLocalDataKeys(new Map([["v1", old], ["v2", replacement]])), "v1");
  const binding = { purpose: "gmail_refresh", userId: randomUUID(), recordId: randomUUID() };
  const token = Buffer.from("synthetic-refresh-token");
  const original = await encryption.seal(token, binding);
  assert.deepEqual(await encryption.open(original, binding), token);
  await assert.rejects(encryption.open(original, { ...binding, recordId: randomUUID() }));
  await assert.rejects(encryption.open(original, { ...binding, purpose: "google_pkce" }));
  const damaged = { ...original, wrappedKey: Buffer.from(original.wrappedKey) };
  damaged.wrappedKey[20] ^= 1;
  await assert.rejects(encryption.open(damaged, binding));
  const rotated = await encryption.rotate(original, binding, "v2");
  assert.deepEqual(rotated.ciphertext, original.ciphertext);
  const onlyReplacement = createTokenEncryption(createLocalDataKeys(new Map([["v2", replacement]])), "v2");
  await assert.rejects(onlyReplacement.open(original, binding));
  assert.deepEqual(await onlyReplacement.open(rotated, binding), token);
});
