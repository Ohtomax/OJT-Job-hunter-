import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { test } from "node:test";
import { DecryptCommand, GenerateDataKeyCommand, ReEncryptCommand } from "@aws-sdk/client-kms";
import pg from "pg";
import { createKmsDataKeys } from "../dist/integrations/kms-data-keys.js";
import { createTokenEncryption } from "../dist/modules/gmail/token-envelope.js";
import { resolveRefreshGrant } from "../dist/modules/gmail/refresh-grant.js";

const owner = "10000000-0000-4000-8000-000000000001";
const connection = "60000000-0000-4000-8000-000000000001";
const binding = { purpose: "gmail_refresh", userId: owner, recordId: connection };

function fixtureKeyService() {
  const records = new Map();
  const calls = [];
  function issue(KeyId, context, key) {
    const CiphertextBlob = randomBytes(48);
    records.set(CiphertextBlob.toString("hex"), { KeyId, context, key: Buffer.from(key) });
    return { CiphertextBlob, KeyId };
  }
  const kms = { send: async (command) => {
    const input = command.input;
    calls.push(command.constructor.name);
    if (command instanceof GenerateDataKeyCommand) {
      const Plaintext = randomBytes(32);
      return { ...issue(input.KeyId, input.EncryptionContext, Plaintext), Plaintext };
    }
    const record = records.get(Buffer.from(input.CiphertextBlob).toString("hex"));
    assert.ok(record);
    if (command instanceof DecryptCommand) {
      assert.equal(record.KeyId, input.KeyId);
      assert.deepEqual(record.context, input.EncryptionContext);
      return { Plaintext: Buffer.from(record.key) };
    }
    assert.ok(command instanceof ReEncryptCommand);
    assert.equal(record.KeyId, input.SourceKeyId);
    assert.deepEqual(record.context, input.SourceEncryptionContext);
    return issue(input.DestinationKeyId, input.DestinationEncryptionContext, record.key);
  } };
  return { calls, encryption: createTokenEncryption(createKmsDataKeys(kms), "fixture-kms-key") };
}

test("the stored token requires its owner, record, and purpose and rejects tampering", async () => {
  const { encryption } = fixtureKeyService();
  const token = Buffer.from("fixture-refresh-content");
  const envelope = await encryption.seal(token, binding);
  assert.equal(Buffer.from(envelope.ciphertext).includes(token), false);
  assert.equal(envelope.nonce.length, 12);
  assert.deepEqual(await encryption.open(envelope, binding), token);
  await assert.rejects(encryption.open(envelope, { ...binding, userId: "other-candidate" }));
  await assert.rejects(encryption.open(envelope, { ...binding, recordId: "other-record" }));
  await assert.rejects(encryption.open(envelope, { ...binding, purpose: "google_pkce" }));
  const changed = Buffer.from(envelope.ciphertext);
  changed[0] ^= 1;
  await assert.rejects(encryption.open({ ...envelope, ciphertext: changed }, binding));
});

test("rotation rewraps only the data key through KMS", async () => {
  const { calls, encryption } = fixtureKeyService();
  const token = Buffer.from("synthetic-token");
  const oldEnvelope = await encryption.seal(token, binding);
  const rotated = await encryption.rotate(oldEnvelope, binding, "replacement-key");
  assert.deepEqual(calls, ["GenerateDataKeyCommand", "ReEncryptCommand"]);
  assert.equal(rotated.keyRef, "replacement-key");
  assert.notDeepEqual(rotated.wrappedKey, oldEnvelope.wrappedKey);
  assert.deepEqual(rotated.ciphertext, oldEnvelope.ciphertext);
  assert.deepEqual(await encryption.open(rotated, binding), token);
});

test("a reconnect without a new refresh grant preserves only the same connected account", async () => {
  const { calls, encryption } = fixtureKeyService();
  const account = { userId: owner, connectionId: connection, subject: "google-fixture" };
  const envelope = await resolveRefreshGrant(encryption, account, "synthetic-token", null);
  const existing = { ...account, state: "connected", envelope };
  assert.equal(await resolveRefreshGrant(encryption, account, undefined, existing), envelope);
  assert.equal(await resolveRefreshGrant(encryption, { ...account, subject: "another" }, undefined, existing), null);
  assert.equal(await resolveRefreshGrant(encryption, account, undefined, { ...existing, state: "reauth_required" }), null);
  assert.equal(await resolveRefreshGrant(encryption, account, undefined, null), null);
  assert.deepEqual(calls, ["GenerateDataKeyCommand"]);
});

test("API database access sees only permitted mailbox status fields", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async () => {
  const pool = new pg.Pool({
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: "ojt_permissions_fixture", user: "ojt_api_fixture",
  });
  try {
    await pool.query("select state, mailbox_email, connected_at, last_sync_at from app.gmail_connections");
    await assert.rejects(pool.query("select token_ciphertext, wrapped_key from app.gmail_connections"),
      error => error.code === "42501");
  } finally {
    await pool.end();
  }
});
