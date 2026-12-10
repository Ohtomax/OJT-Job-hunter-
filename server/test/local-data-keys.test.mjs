import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { localGmail } from "../dist/integrations/local-services.js";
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

test("local Gmail requires explicit mode and only the sandbox allowlist admits test sends", () => {
  const settings = {
    INTEGRATION_MODE: "fixture",
    GOOGLE_CLIENT_ID: "synthetic-client-id",
    GOOGLE_CLIENT_SECRET: "synthetic-client-secret",
    LOCAL_MAIL_KEY_REF: "v1",
    LOCAL_MAIL_KEYS: JSON.stringify({ v1: "ab".repeat(32) }),
    TEST_RECIPIENT_ALLOWLIST: " Approved@Example.com ",
  };
  const old = Object.fromEntries(Object.keys(settings).map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, settings);
    assert.equal(localGmail(), undefined);
    process.env.INTEGRATION_MODE = "sandbox";
    const sandbox = localGmail();
    assert.equal(sandbox.mode, "sandbox");
    assert.equal(sandbox.allows("approved@example.com"), true);
    assert.equal(sandbox.allows("other@example.com"), false);
    process.env.INTEGRATION_MODE = "production";
    const live = localGmail();
    assert.equal(live.mode, "live");
    assert.equal(live.allows("other@example.com"), true);
    assert.equal(live.allows("hiring@example.test"), false);
  } finally {
    for (const [key, value] of Object.entries(old)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
