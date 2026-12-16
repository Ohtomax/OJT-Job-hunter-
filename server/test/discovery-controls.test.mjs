import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";

test("concurrent workspace settings edits preserve the winning version across reconnects", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const api = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const owner = randomUUID();
  context.after(async () => {
    await admin.query("delete from app.profiles where user_id = $1", [owner]);
    await Promise.all([admin.end(), api.end()]);
  });
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);

  async function scoped(pool, operation) {
    const client = await pool.connect();
    try {
      await client.query("begin");
      await client.query("select set_config('app.user_id', $1, true)", [owner]);
      const result = await operation(client);
      await client.query("commit");
      return result.rows[0];
    } catch (error) {
      await client.query("rollback");
      throw error;
    } finally {
      client.release();
    }
  }

  const updates = await Promise.all(["visible", "background"].map(mode =>
    scoped(api, client => client.query(
      "select * from app.update_automation_settings(1, $1, true)", [mode],
    ))));
  const winner = updates.find(result => result.user_id === owner);
  assert.equal(updates.filter(result => result.user_id === owner).length, 1);
  assert.equal(winner.version, "2");
  const reopened = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  context.after(() => reopened.end());
  const stored = await scoped(reopened, client => client.query("select * from app.get_automation_settings()"));
  assert.equal(stored.browser_mode, winner.browser_mode);
  assert.equal(stored.discovery_paused, true);
  assert.equal(stored.version, "2");
});

test("the loopback API shows source coverage and scopes automation controls", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const owner = randomUUID();
  const source = randomUUID();
  const run = randomUUID();
  const server = createServer();
  context.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await admin.query("delete from app.discovery_runs where user_id = $1", [owner]).catch(() => {});
    await admin.query("delete from app.profiles where user_id = $1", [owner]);
    await Promise.all([admin.end(), pool.end()]);
  });
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query(`insert into app.discovery_sources (id,user_id,adapter_id,module,platform,method,name,scope,
    simulated,catalog_revision,reviewed_at,interval_minutes)
    values ($1,$2,'controls_http','jobs','fixture','api','Fixture board','Fixture',true,repeat('b',64),now(),60)`,
  [source, owner]);
  await admin.query(`insert into app.discovery_runs (id,user_id,source_id,source_revision,run_key)
    values ($1,$2,$3,1,'sample')`, [run, owner, source]);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const webOrigin = `http://127.0.0.1:${server.address().port}`;
  server.on("request", createApp({ pool, webOrigin, rateStore: { retryAfter: async () => 0 },
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture" } }));
  const call = (path, method = "GET", body, origin = webOrigin) => fetch(`${webOrigin}/api/v1${path}`, {
    method, headers: { Origin: origin, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  const sourceList = await call("/discovery/sources?module=jobs");
  assert.equal(sourceList.status, 200);
  assert.deepEqual((await sourceList.json()).items.map(item => [item.id, item.health, item.coverage]),
    [[source, "disabled", "unverified"]]);
  const settings = await call("/automation");
  assert.equal(settings.status, 200);
  assert.equal((await settings.json()).browser_mode, "background");
  assert.equal((await call("/automation", "PATCH", { expected_version: 1, discovery_paused: true },
    "https://other.example.test")).status, 403);
  assert.equal((await call("/automation", "PATCH", { expected_version: 1, browser_mode: "assisted" })).status, 422);
  assert.equal((await call("/automation", "PATCH", { expected_version: 1, discovery_paused: true })).status, 200);
  assert.equal((await call("/automation", "PATCH", { expected_version: 1, browser_mode: "visible" })).status, 409);
  assert.equal((await call(`/automation/runs/${run}/show`, "POST")).status, 409);
  assert.equal((await call(`/automation/runs/${run}/stop`, "POST")).status, 202);
  assert.equal((await call(`/automation/runs/${randomUUID()}/stop`, "POST")).status, 404);
  assert.equal((await call(`/discovery/sources/${source}`, "PATCH", { expected_version: 1, interval_minutes: 75 })).status, 200);
  const status = await call("/automation");
  assert.equal((await status.json()).active_runs[0].status, "stopping");

  const scenarios = [
    ["completed", null, "ready", "verified"],
    ["partial", "page_limit", "ready", "limited"],
    ["deferred", "provider_throttled", "deferred", "unverified"],
  ];
  for (const [runState, reason, health, coverage] of scenarios) {
    const id = randomUUID();
    await admin.query(`insert into app.discovery_sources (id,user_id,adapter_id,module,platform,method,name,scope,
      simulated,catalog_revision,reviewed_at,interval_minutes,enabled)
      values ($1,$2,$3,'jobs','fixture','api',$3,'Test only',false,repeat('c',64),now(),60,true)`, [id, owner, runState]);
    await admin.query(`insert into app.discovery_runs (user_id,source_id,source_revision,run_key,status,reason,finished_at)
      values ($1,$2,1,'scenario',$3,$4,case when $3 in ('completed','partial') then now() end)`,
    [owner, id, runState, reason]);
    const results = (await (await call("/discovery/sources")).json()).items;
    const found = results.find(item => item.id === id);
    assert.deepEqual([found.health, found.coverage, found.reason], [health, coverage, reason]);
  }
  await admin.query(`update app.discovery_sources set reviewed_at=now()-interval '1 day', expires_at=now()-interval '1 hour'
    where user_id=$1 and adapter_id='completed'`, [owner]);
  const blocked = (await (await call("/discovery/sources")).json()).items.find(item => item.name === "completed");
  assert.equal(blocked.health, "blocked");
});

test("local API binds authorized roots and prevents unconfirmed Freelancer activation", {
  skip: !process.env.OJT_GROUP_API_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: process.env.OJT_GROUP_API_FIXTURE_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const owner = randomUUID();
  const server = createServer();
  context.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await Promise.all([admin.end(), pool.end()]);
  });
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  const source = randomUUID();
  await admin.query(`insert into app.discovery_sources (id,user_id,adapter_id,module,platform,method,name,scope,
      simulated,catalog_revision,reviewed_at,interval_minutes)
    values ($1,$2,'freelancer_web','freelancer','freelancer','browser','Web development',
      'https://www.freelancer.com/jobs/web-development/',false,repeat('f',64),now(),60)`, [source, owner]);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const webOrigin = "http://127.0.0.1:" + server.address().port;
  server.on("request", createApp({ pool, webOrigin, rateStore: { retryAfter: async () => 0 },
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture" } }));
  const write = (path, method, body) => fetch(webOrigin + "/api/v1/discovery/" + path, {
    method, headers: { Origin: webOrigin, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  const add = body => write("facebook-groups", "POST", body);
  const url = "https://facebook.com/groups/123455/";
  assert.equal((await add({ url })).status, 422);
  assert.equal((await add({ url: url + "posts/1", authorized: true })).status, 422);
  const added = await add({ url, authorized: true });
  assert.equal(added.status, 200);
  assert.deepEqual(await added.json(), await (await add({ url, authorized: true })).json());
  const patch = body => write("sources/" + source, "PATCH", { enabled: true, expected_version: 1, ...body });
  assert.equal((await patch({})).status, 422);
  assert.equal((await patch({ authorized: true })).status, 200);
});
