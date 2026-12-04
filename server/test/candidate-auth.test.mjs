import assert from "node:assert/strict";
import { once } from "node:events";
import { setTimeout } from "node:timers/promises";
import { test } from "node:test";
import express from "express";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import pg from "pg";
import { handleHttpError, requestContext } from "../dist/http/errors.js";
import { createCandidateTransaction } from "../dist/integrations/candidate-transaction.js";
import { createSupabaseAuthenticator, requireCandidate } from "../dist/middleware/candidate-auth.js";

const owner = "10000000-0000-4000-8000-000000000001";
const otherOwner = "10000000-0000-4000-8000-000000000002";
const confirmedUser = { id: owner, email_confirmed_at: "2026-12-04T00:00:00Z", app_metadata: {} };

async function listen(app, context) {
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  return `http://127.0.0.1:${server.address().port}`;
}

test("the profile route accepts confirmed candidate JWTs and handles signing key rotation", async (context) => {
  const first = await generateKeyPair("ES256");
  const rotated = await generateKeyPair("ES256");
  const initialKey = { ...await exportJWK(first.publicKey), kid: "first", alg: "ES256" };
  const rotatedKey = { ...await exportJWK(rotated.publicKey), kid: "rotated", alg: "ES256" };
  let jwks = [initialKey];
  let account = confirmedUser;
  let jwksReads = 0;
  const auth = express();
  auth.get("/auth/v1/.well-known/jwks.json", (_request, response) => {
    jwksReads += 1;
    response.json({ keys: jwks });
  });
  auth.get("/auth/v1/user", (_request, response) => response.json(account));
  const authOrigin = await listen(auth, context);

  const authenticate = createSupabaseAuthenticator({
    supabaseUrl: authOrigin, supabasePublishableKey: "fixture-public-key", audience: "authenticated",
  });
  const server = express();
  server.use(requestContext);
  server.get("/api/v1/profile", requireCandidate(authenticate), (_request, response) =>
    response.json({ user_id: response.locals.candidate.userId }),
  );
  server.use(handleHttpError);
  const origin = await listen(server, context);

  const sign = ({
    iss = `${authOrigin}/auth/v1`, aud = "authenticated", expiration = "1m",
    key = first.privateKey, kid = "first", sub = owner,
  } = {}) => new SignJWT({ role: "authenticated" }).setProtectedHeader({ alg: "ES256", kid })
    .setSubject(sub).setIssuedAt().setIssuer(iss).setAudience(aud).setExpirationTime(expiration).sign(key);
  const profile = (token) => fetch(`${origin}/api/v1/profile`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });

  const good = await profile(await sign());
  assert.equal(good.status, 200);
  assert.deepEqual(await good.json(), { user_id: owner });

  for (const token of [
    undefined,
    await sign({ iss: "https://foreign.example.test/auth/v1" }),
    await sign({ aud: "other" }),
    await sign({ expiration: "1s ago" }),
    await sign({ key: rotated.privateKey }),
    await sign({ sub: "not-a-uuid" }),
  ]) {
    const denied = await profile(token);
    assert.equal(denied.status, 401);
    const { error } = await denied.json();
    assert.equal(error.code, "authentication_required");
    assert.match(error.request_id, /^[0-9a-f-]+$/);
  }
  assert.equal(jwksReads, 1);

  for (const invalid of [
    { ...confirmedUser, email_confirmed_at: null },
    { ...confirmedUser, app_metadata: { ojt_storage_role: "api" } },
    { ...confirmedUser, id: otherOwner },
  ]) {
    account = invalid;
    assert.equal((await profile(await sign())).status, 401);
  }

  account = confirmedUser;
  jwks = [rotatedKey];
  await setTimeout(1_050);
  assert.equal((await profile(await sign({ key: rotated.privateKey, kid: "rotated" }))).status, 200);
  assert.equal(jwksReads, 2);
});

test("transactions set local identity and clean up even through query failures", async () => {
  let subject;
  const statements = [];
  const pool = {
    connect: async () => ({
      query: async (sql, [userId] = []) => {
        statements.push(sql);
        if (sql.includes("set_config")) subject = userId;
        if (sql === "commit" || sql === "rollback") subject = undefined;
      },
      release: (discard) => assert.equal(discard, false),
    }),
  };
  const run = createCandidateTransaction(pool);

  await assert.rejects(run({ userId: owner }, async () => {
    assert.equal(subject, owner);
    throw new Error("synthetic failure");
  }), /synthetic failure/);
  assert.equal(subject, undefined);
  assert.equal(await run({ userId: otherOwner }, async () => subject), otherOwner);
  assert.equal(subject, undefined);
  assert.deepEqual(statements.map((statement) => statement.split("(")[0]),
    ["begin", "select set_config", "rollback", "begin", "select set_config", "commit"]);
});

test("a reused PostgreSQL connection cannot carry an earlier candidate identity", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async () => {
  const pool = new pg.Pool({
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: "ojt_permissions_fixture", user: "ojt_api_fixture", max: 1,
  });
  try {
    const run = createCandidateTransaction(pool);
    const select = "select user_id from app.profiles order by user_id";
    assert.deepEqual((await run({ userId: owner }, (client) => client.query(select))).rows, [{ user_id: owner }]);
    assert.equal((await pool.query(select)).rowCount, 0);
    assert.deepEqual((await run({ userId: otherOwner }, (client) => client.query(select))).rows, [{ user_id: otherOwner }]);
  } finally {
    await pool.end();
  }
});
