import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { parseProfilePatch } from "../dist/modules/profile/profile-validator.js";

test("profile validation bounds caps, requires IANA zones, and redacts unknown fields", () => {
  for (const input of [
    { expected_version: 1, daily_email_cap: -1 },
    { expected_version: 1, time_zone: "+08:00" },
    { expected_version: 1, time_zone: "Unknown/Fixture" },
    { expected_version: 1 },
    { expected_version: 1, "synthetic-private-name": "some value" },
  ]) {
    assert.throws(() => parseProfilePatch(input), (error) => {
      assert.equal(error.status, 422);
      assert.doesNotMatch(JSON.stringify(error.fields), /synthetic-private-name/);
      return true;
    });
  }
  assert.deepEqual(parseProfilePatch({ expected_version: 1, daily_email_cap: 0, full_name: " Alex " }),
    { expected_version: 1, daily_email_cap: 0, full_name: "Alex" });
});

test("the profile endpoints provision once and fence concurrent edits in PostgreSQL", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const config = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const owner = randomUUID();
  const fixturePool = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const app = createApp({
    pool, authenticate: async () => ({ userId: owner }),
    rateStore: { retryAfter: async () => 0 }, webOrigin: "http://localhost:5173",
  });
  const server = app.listen(0, "127.0.0.1");
  context.after(async () => {
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await pool.end();
    await fixturePool.end();
  });
  await once(server, "listening");
  await fixturePool.query("insert into auth.users (id) values ($1)", [owner]);

  const url = `http://127.0.0.1:${server.address().port}/api/v1/profile`;
  const headers = { authorization: "Bearer ey.a.b", "content-type": "application/json" };
  const patch = (body) => fetch(url, { method: "PATCH", headers, body: JSON.stringify(body) });

  const initial = await Promise.all([fetch(url, { headers }), fetch(url, { headers })]);
  for (const result of initial) {
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), {
      user_id: owner, full_name: null, time_zone: "Asia/Manila", daily_email_cap: 10,
      active_cv_version_id: null, version: 1,
    });
  }
  assert.equal((await fixturePool.query("select user_id from app.profiles where user_id = $1", [owner])).rowCount, 1);

  const edits = await Promise.all([
    patch({ expected_version: 1, daily_email_cap: 0 }), patch({ expected_version: 1, daily_email_cap: 5 }),
  ]);
  assert.deepEqual(edits.map(result => result.status).sort(), [200, 409]);
  const stored = await edits.find(result => result.ok).json();
  assert.equal(stored.version, 2);
  assert.equal((await edits.find(result => result.status === 409).json()).error.code, "version_conflict");

  const sameValue = await patch({ expected_version: 2, daily_email_cap: stored.daily_email_cap });
  assert.equal(sameValue.status, 200);
  assert.equal((await sameValue.json()).version, 3);
  assert.equal((await patch({ expected_version: 3, daily_email_cap: 1001 })).status, 422);
  assert.equal((await patch({ expected_version: 3, time_zone: "Invalid/Zone" })).status, 422);
});
