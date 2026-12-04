import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { createGoogleMailAuth, digest } from "../dist/integrations/google-mail-auth.js";
import { createConsentService } from "../dist/modules/gmail/consent-service.js";
import { createTokenEncryption } from "../dist/modules/gmail/token-envelope.js";

const webOrigin = "http://localhost:5173";
const scopes = ["openid", "https://www.googleapis.com/auth/gmail.send", "https://www.googleapis.com/auth/gmail.readonly"];
const googleOptions = { clientId: "synthetic-client", clientSecret: "synthetic-secret", redirectUri: "http://localhost:3000/api/v1/gmail/callback" };

test("the Google adapter verifies the signed account, nonce and exact scopes before using Gmail", async (context) => {
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const jwk = { ...await exportJWK(publicKey), kid: "fixture", alg: "RS256" };
  const signed = await new SignJWT({ nonce: "nonce-value" })
    .setProtectedHeader({ alg: "RS256", kid: "fixture" }).setIssuer("https://accounts.google.com")
    .setAudience(googleOptions.clientId).setSubject("stable-account").setIssuedAt().setExpirationTime("1m").sign(privateKey);
  let granted = scopes;
  let profiles = 0;
  context.mock.method(globalThis, "fetch", async (input, options) => {
    const url = String(input);
    if (url === "https://www.googleapis.com/oauth2/v3/certs") return Response.json({ keys: [jwk] });
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("redirect_uri"), googleOptions.redirectUri);
      assert.equal(options.body.get("code_verifier"), "fixture-verifier");
      return Response.json({
        access_token: "fixture-access", refresh_token: "fixture-refresh", id_token: signed,
        scope: granted.join(" "), token_type: "Bearer",
      });
    }
    assert.equal(url, "https://gmail.googleapis.com/gmail/v1/users/me/profile");
    assert.equal(options.headers.Authorization, "Bearer fixture-access");
    profiles += 1;
    return Response.json({ emailAddress: "Candidate@example.test" });
  });
  const client = createGoogleMailAuth(googleOptions);
  const result = await client.exchange("fixture-code", "fixture-verifier", digest("nonce-value"));
  assert.equal(result.subject, "stable-account");
  assert.equal(result.address, "candidate@example.test");
  assert.deepEqual(result.scopes, scopes);
  await assert.rejects(client.exchange("fixture-code", "fixture-verifier", digest("different-nonce")));
  granted = ["openid"];
  await assert.rejects(client.exchange("fixture-code", "fixture-verifier", digest("nonce-value")));
  assert.equal(profiles, 1);
});

test("the bound callback consumes state once and seals one connection in PostgreSQL", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const database = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...database, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...database, user: "ojt_api_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID();
  const subject = randomUUID();
  await admin.query("insert into auth.users(id) values ($1)", [owner]);
  const dataKeys = new Map();
  const encryption = createTokenEncryption({
    generate: async (keyRef, context) => {
      const wrappedKey = randomBytes(24);
      const plaintext = randomBytes(32);
      dataKeys.set(wrappedKey.toString("hex"), { context, plaintext: Buffer.from(plaintext) });
      return { wrappedKey, plaintext, keyRef };
    },
    unwrap: async ({ wrappedKey }, context) => {
      const entry = dataKeys.get(Buffer.from(wrappedKey).toString("hex"));
      assert.deepEqual(entry.context, context);
      return Buffer.from(entry.plaintext);
    },
  }, "fixture-key");
  const authorizationUrl = createGoogleMailAuth(googleOptions).authorizationUrl;
  let exchanges = 0;
  let expectedChallenge;
  let expectedNonce;
  const google = {
    authorizationUrl,
    exchange: async (code, verifier, nonceHash) => {
      exchanges += 1;
      assert.equal(code, "fixture-code");
      assert.equal(digest(verifier).toString("base64url"), expectedChallenge);
      assert.deepEqual(nonceHash, digest(expectedNonce));
      return { subject, address: `${subject}@example.test`, scopes, refreshToken: "synthetic-refresh-only" };
    },
  };
  const app = createApp({
    pool, rateStore: { retryAfter: async () => 0 }, webOrigin,
    authenticate: async () => ({ userId: owner }),
    googleConsent: { service: createConsentService(pool, google, encryption), secureCookie: false },
  });
  const listener = app.listen(0, "127.0.0.1");
  await once(listener, "listening");
  context.after(() => new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${listener.address().port}/api/v1/gmail`;
  async function start() {
    const response = await fetch(`${base}/connect`, {
      method: "POST", headers: { "Authorization": "Bearer ey.a.b", "Content-Type": "application/json", Origin: webOrigin },
      body: "{}",
    });
    assert.equal(response.status, 200);
    const rawCookie = response.headers.get("set-cookie");
    assert.match(rawCookie, /Path=\/api\/v1\/gmail\/callback/);
    assert.match(rawCookie, /HttpOnly/);
    assert.match(rawCookie, /SameSite=Lax/);
    const output = await response.json();
    assert.deepEqual(Object.keys(output).sort(), ["authorization_url", "expires_at"]);
    const url = new URL(output.authorization_url);
    assert.deepEqual(url.searchParams.get("scope").split(" "), scopes);
    expectedChallenge = url.searchParams.get("code_challenge");
    expectedNonce = url.searchParams.get("nonce");
    return { state: url.searchParams.get("state"), cookie: rawCookie.split(";")[0] };
  }
  const callback = ({ state, cookie }, operation = "code=fixture-code") =>
    fetch(`${base}/callback?state=${state}&${operation}`, { headers: { Cookie: cookie }, redirect: "manual" });

  const first = await start();
  const mismatched = { ...first, cookie: `ojt_gmail_oauth=${randomBytes(32).toString("base64url")}` };
  assert.equal((await callback(mismatched)).status, 400);
  const successful = await Promise.all([callback(first), callback(first)]);
  assert.deepEqual(successful.map(response => response.status).sort(), [303, 400]);
  assert.equal(successful.find(response => response.status === 303).headers.get("location"),
    `${webOrigin}/settings/connections?gmail=connected`);
  assert.equal(exchanges, 1);
  const { rows } = await admin.query("select google_subject, token_ciphertext from app.gmail_connections where user_id = $1", [owner]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].google_subject, subject);
  assert.equal(rows[0].token_ciphertext.includes(Buffer.from("synthetic-refresh-only")), false);

  const denied = await start();
  assert.equal((await callback(denied, "error=access_denied")).headers.get("location"),
    `${webOrigin}/settings/connections?gmail=cancelled`);
  assert.equal((await callback(denied)).status, 400);
  const stale = await start();
  await admin.query(
    "update app.oauth_attempts set created_at = now() - interval '2 minutes', expires_at = now() - interval '1 minute' where state_digest = $1",
    [digest(stale.state)],
  );
  assert.equal((await callback(stale)).status, 400);
  assert.equal(exchanges, 1);
});
