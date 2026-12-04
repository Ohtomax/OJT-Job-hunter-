import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { createClient } from "redis";
import { createApp } from "../dist/http/app.js";
import { createRedisRateStore } from "../dist/integrations/redis-rate-store.js";

const webOrigin = "http://localhost:5173";
const authorized = { authorization: "Bearer ey.a.b", origin: webOrigin };

async function start(context, rateStore, userId, trustedProxies) {
  const pool = { connect: async () => { throw new Error("Unexpected database access"); } };
  const app = createApp({ pool, authenticate: async () => ({ userId }), rateStore, webOrigin, trustedProxies });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}/api/v1`;
}

test("origins, body sizes, media types and malformed JSON follow the HTTP contract", async (context) => {
  const origin = await start(context, { retryAfter: async () => 0 }, randomUUID());
  const badOrigin = await fetch(`${origin}/profile`, { headers: { origin: "https://foreign.example.test" } });
  assert.equal(badOrigin.status, 403);
  assert.equal(badOrigin.headers.get("access-control-allow-origin"), null);
  const preflight = await fetch(`${origin}/gmail/connect`, {
    method: "OPTIONS", headers: {
      origin: webOrigin, "access-control-request-method": "POST", "access-control-request-headers": "Authorization,Content-Type",
    },
  });
  assert.equal(preflight.status, 204);
  assert.equal(preflight.headers.get("access-control-allow-origin"), webOrigin);
  assert.equal(preflight.headers.get("access-control-allow-credentials"), "true");

  for (const [body, contentType, status] of [
    ['{"expected_version":', "application/json", 400],
    [JSON.stringify({ body: "x".repeat(512 * 1024) }), "application/json", 413],
    ["payload", "text/plain", 415],
  ]) {
    const result = await fetch(`${origin}/profile`, {
      method: "PATCH", headers: { ...authorized, "content-type": contentType }, body,
    });
    assert.equal(result.status, status);
    assert.equal(result.headers.get("access-control-allow-origin"), webOrigin);
    assert.equal(result.headers.get("access-control-allow-credentials"), null);
    assert.doesNotMatch(await result.text(), /payload|expected_version/);
  }
});

test("broken rate storage fails closed with a safe 503 response", async (context) => {
  const origin = await start(context, {
    retryAfter: async () => { throw new Error("synthetic private endpoint"); },
  }, randomUUID());
  const response = await fetch(`${origin}/profile`, { headers: authorized });
  assert.equal(response.status, 503);
  const { error } = await response.json();
  assert.equal(error.code, "admission_unavailable");
  assert.doesNotMatch(JSON.stringify(error), /synthetic private endpoint/);
});

test("two API replicas share the Gmail initiation limit through Redis", {
  skip: !process.env.OJT_FIXTURE_REDIS_PORT,
}, async (context) => {
  const fixtureUrl = `redis://127.0.0.1:${Number(process.env.OJT_FIXTURE_REDIS_PORT)}`;
  const first = createClient({ url: fixtureUrl });
  const second = createClient({ url: fixtureUrl });
  await Promise.all([first.connect(), second.connect()]);
  context.after(() => Promise.all([first.close(), second.close()]));
  const candidate = randomUUID();
  const replicas = await Promise.all([first, second].map(redis => start(context, createRedisRateStore(redis), candidate)));
  for (let index = 0; index < 11; index += 1) {
    const response = await fetch(`${replicas[index % 2]}/gmail/connect`, {
      method: "POST", headers: { ...authorized, "content-type": "application/json" }, body: "{}",
    });
    if (index < 10) {
      assert.equal(response.status, 404); // Consent handler is a separate Phase 1 task.
    } else {
      assert.equal(response.status, 429);
      assert.ok(Number(response.headers.get("Retry-After")) > 0);
      assert.equal((await response.json()).error.code, "rate_limited");
    }
  }
});
