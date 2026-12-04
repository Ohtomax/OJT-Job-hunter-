import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";

test("readiness reflects database failure and liveness remains available", async (context) => {
  let databaseAvailable = true;
  const app = createApp({
    pool: {
      query: async ({ text, query_timeout }) => {
        assert.equal(text, "select 1");
        assert.equal(query_timeout, 1_000);
        if (!databaseAvailable) throw new Error("Synthetic private host and connection reference");
      },
    },
    authenticate: async () => { throw new Error("Health probes must not require authentication"); },
    rateStore: { retryAfter: async () => 0 },
    webOrigin: "http://localhost:5173",
  });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  const ready = await fetch(`${origin}/health/ready`);
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { status: "ready" });

  databaseAvailable = false;
  const unavailable = await fetch(`${origin}/health/ready`);
  assert.equal(unavailable.status, 503);
  assert.deepEqual(await unavailable.json(), { status: "unavailable" });
  const live = await fetch(`${origin}/health/live`);
  assert.equal(live.status, 200);
  assert.deepEqual(await live.json(), { status: "ok" });
});

test("the readiness probe queries PostgreSQL and fails after the pool closes", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const pool = new pg.Pool({
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: "ojt_permissions_fixture", user: "ojt_api_fixture",
  });
  const app = createApp({
    pool, authenticate: async () => { throw new Error("Unexpected authentication"); },
    rateStore: { retryAfter: async () => 0 }, webOrigin: "http://localhost:5173",
  });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    assert.equal((await fetch(`${origin}/health/ready`)).status, 200);
  } finally {
    await pool.end();
  }
  assert.equal((await fetch(`${origin}/health/ready`)).status, 503);
  assert.equal((await fetch(`${origin}/health/live`)).status, 200);
});
