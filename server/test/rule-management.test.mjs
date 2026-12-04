import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { parseRuleCreate, parseRulePatch } from "../dist/modules/rules/rule-validator.js";

test("rules reject normalized duplicates, contradictory phrases and invalid limits", () => {
  const input = { rule_id: randomUUID(), name: "Internships", target_titles: ["Software Engineer Intern"] };
  assert.equal(parseRuleCreate(input).settings.mode, "approval_queue");
  assert.equal(parseRuleCreate(input).settings.daily_email_cap, 5);
  for (const check of [
    { target_titles: ["Straße Intern", "STRASSE Intern"] },
    { required_keywords: ["Full-stack Developer"], excluded_keywords: ["STACK"] },
    { daily_email_cap: 101 },
    { locations: ["---"] },
    { work_modes: ["remote", "remote"] },
  ]) {
    assert.throws(() => parseRuleCreate({ ...input, ...check }), error => error.status === 422);
  }
  assert.throws(() => parseRulePatch({ expected_version: 2 }), error => error.status === 422);
});

test("rule create, edit, disable and listing are tenant-scoped and versioned", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const config = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const first = randomUUID();
  const second = randomUUID();
  await admin.query("insert into auth.users(id) values ($1),($2)", [first, second]);
  const app = createApp({
    pool, webOrigin: "http://localhost:5173", rateStore: { retryAfter: async () => 0 },
    authenticate: async token => ({ userId: token === "ey.a.b" ? first : second }),
  });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/v1/rules`;
  const send = (method, body, path = "", token = "ey.a.b") => fetch(url + path, {
    method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const id = randomUUID();
  const original = {
    rule_id: id, name: "Web internships", mode: "auto_send", enabled: true,
    target_titles: ["Software Engineer Intern", "Full-stack Developer"],
    required_keywords: ["TypeScript"], excluded_keywords: ["Senior"], locations: ["Manila"],
    work_modes: ["remote", "hybrid"], daily_email_cap: 3, min_match_score: 75,
  };
  const created = await send("POST", original);
  assert.equal(created.status, 201);
  const rule = await created.json();
  const { rule_id, ...settings } = original;
  assert.deepEqual(rule, { ...settings, id, version: 1, created_at: rule.created_at });
  assert.equal((await send("POST", original)).status, 200);
  assert.equal((await send("POST", { ...original, daily_email_cap: 4 })).status, 409);
  assert.equal((await send("PATCH", { expected_version: 1, excluded_keywords: ["typescript"] }, `/${id}`)).status, 422);
  assert.equal((await send("PATCH", { expected_version: 1, enabled: false }, `/${id}`, "ey.b.c")).status, 404);

  const contested = await Promise.all([
    send("PATCH", { expected_version: 1, enabled: false }, `/${id}`),
    send("PATCH", { expected_version: 1, daily_email_cap: 0 }, `/${id}`),
  ]);
  assert.deepEqual(contested.map(result => result.status).sort(), [200, 409]);
  assert.equal((await contested.find(result => result.ok).json()).version, 2);
  const replay = await send("POST", original);
  assert.equal(replay.status, 200);
  assert.equal((await replay.json()).version, 2);
  const disabled = await send("PATCH", { expected_version: 2, enabled: false }, `/${id}`);
  assert.equal(disabled.status, 200);
  assert.equal((await disabled.json()).enabled, false);
  assert.equal((await send("POST", original, "", "ey.b.c")).status, 201);
  assert.equal((await send("POST", { ...original, rule_id: randomUUID() })).status, 201);
  const page = await (await send("GET", null, "?limit=1")).json();
  assert.equal(page.items.length, 1);
  assert.ok(page.next_cursor);
  const following = await (await send("GET", null, `?limit=1&cursor=${page.next_cursor}`)).json();
  assert.equal(following.items[0].id, id);
  assert.equal(following.next_cursor, null);
  assert.equal((await send("GET", null, `?limit=1&cursor=${page.next_cursor}`, "ey.b.c")).status, 400);
});
