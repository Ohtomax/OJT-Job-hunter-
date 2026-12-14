import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";

const digest = text => createHash("sha256").update(text).digest("hex");
test("lead receipts promote link identity and the versioned workspace preserves suppression", {
  skip: !process.env.OJT_DISCOVERY_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { database: process.env.OJT_DISCOVERY_FIXTURE_DB, host: "127.0.0.1",
    port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const api = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  const owner = randomUUID();
  const source = randomUUID();
  const server = createServer();
  context.after(() => Promise.all([admin.end(), api.end(), intake.end(), new Promise(resolve => server.close(resolve))]));
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  await admin.query(`insert into app.discovery_sources(id,user_id,adapter_id,module,platform,method,name,scope,
    simulated,catalog_revision,reviewed_at,enabled)
    values($1,$2,'projects_fixture','freelancer','freelancer','alert','Projects','Local fixture',true,repeat('a',64),now(),true)`,
  [source, owner]);
  const link = "https://freelancer.example.test/projects/fixture";
  async function deliver(label, stable) {
    const parts = [{ identity_key: digest(stable ? "project-id" : link), link_digest: digest(link), link, stable_id: stable,
      title: "Build a website", excerpt: "Looking for a website developer.", skills: ["TypeScript"],
      budget_currency: "PHP", budget_basis: "fixed", budget_min: "15000", budget_max: "30000", contact_instruction: "proposal",
      availability: "open", content_digest: digest("fixed description") }];
    const db = await intake.connect();
    try {
      await db.query("select app.queue_alert_receipts($1,1,$2)", [source, [digest(label)]]);
      const job = (await db.query("select * from app.claim_job('ingest_alert',90)")).rows[0];
      await db.query("begin");
      await db.query("select set_config('app.job_id',$1,true),set_config('app.lease_token',$2,true)", [job.job_id, job.lease_token]);
      const result = await db.query("select app.commit_lead_alert_receipt($1,$2,0,0,7) as saved",
        [new Date(), JSON.stringify(parts)]);
      assert.equal(result.rows[0].saved, true);
      await db.query("commit");
    } catch (error) {
      await db.query("rollback");
      throw error;
    } finally { db.release(); }
  }
  await deliver("first", false);
  await deliver("promotion", true);
  const stored = (await admin.query("select id,version,identity_key from app.leads where user_id=$1", [owner])).rows;
  assert.equal(stored.length, 1);
  const { id } = stored[0];
  assert.equal(stored[0].identity_key, digest("project-id"));
  assert.equal((await admin.query("select id from app.jobs where user_id=$1 and kind='evaluate_lead'", [owner])).rowCount, 2);
  assert.deepEqual((await admin.query("select kind from app.jobs where user_id=$1 and kind in ('evaluate','dispatch')", [owner])).rows, []);

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = `http://127.0.0.1:${server.address().port}`;
  server.on("request", createApp({ pool: api, webOrigin: origin, rateStore: { retryAfter: async () => 0 },
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture" } }));
  const request = (path, method = "GET", body) => fetch(`${origin}/api/v1${path}`, {
    method, headers: { Origin: origin, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  const defaults = await (await request("/lead-preferences/freelancer")).json();
  assert.equal(defaults.version, 1);
  const invalid = await request("/lead-preferences/freelancer", "PATCH", { expected_version: 1, include: ["Web"], exclude: ["web"] });
  assert.equal(invalid.status, 422);
  assert.equal((await request("/lead-preferences/freelancer", "PATCH", { expected_version: 1, exclude: ["agency"] })).status, 200);
  assert.equal((await request("/leads?module=facebook&source_id=" + source)).status, 422);
  const list = await request("/leads?module=freelancer&q=website");
  assert.equal(list.status, 200);
  assert.deepEqual((await list.json()).items.map(item => item.id), [id]);
  let lead = await (await request(`/leads/${id}`)).json();
  assert.equal(lead.link, link);
  assert.equal((await request(`/leads/${id}`, "PATCH", { expected_version: 1, state: "saved" })).status, 409);
  assert.equal((await request(`/leads/${id}`, "PATCH", { expected_version: lead.version, state: "contacted" })).status, 409);
  const action = await request(`/leads/${id}`, "PATCH", { expected_version: lead.version, state: "bid_submitted",
    follow_up_at: "2027-01-01T02:00:00Z" });
  assert.equal(action.status, 200);
  lead = await action.json();
  assert.ok(lead.action_at);
  const suppression = await request(`/leads/${id}`, "PATCH", { expected_version: lead.version, state: "do_not_contact" });
  assert.equal(suppression.status, 200);
  const suppressed = await suppression.json();
  assert.deepEqual(Object.keys(suppressed).sort(), ["expires_at", "id", "module", "state", "version"]);
  await deliver("repeat-alias", false);
  assert.equal((await admin.query("select id from app.leads where user_id=$1", [owner])).rowCount, 1);
  assert.equal((await admin.query("select id from app.lead_origins where user_id=$1", [owner])).rowCount, 0);
  assert.equal((await request(`/leads/${id}`, "DELETE", { expected_version: suppressed.version })).status, 204);
  assert.equal((await request(`/leads/${id}`)).status, 404);
  await deliver("new-after-deletion", true);
  await admin.query("update app.leads set purge_at=now()-interval '1 day' where user_id=$1", [owner]);
  assert.equal((await (await request("/leads?module=freelancer")).json()).items.length, 0);
  await intake.query("select app.purge_expired_leads()");
  assert.equal((await admin.query("select id from app.leads where user_id=$1", [owner])).rowCount, 0);
  assert.equal((await admin.query("select id from app.lead_origins where user_id=$1", [owner])).rowCount, 0);
});
