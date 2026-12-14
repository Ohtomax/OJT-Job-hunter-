import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { createLeadEvaluationWorker } from "../dist/handlers/lead-evaluation-job.js";

test("lead evaluation rechecks retained requests and preserves user drafts and match identity", {
  skip: !process.env.OJT_DISCOVERY_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { database: process.env.OJT_DISCOVERY_FIXTURE_DB, host: "127.0.0.1",
    port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const worker = new pg.Pool({ ...config, user: "ojt_lead_evaluation_fixture" });
  context.after(() => Promise.all([admin.end(), worker.end()]));
  const owner = randomUUID();
  const source = randomUUID();
  const lead = randomUUID();
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  await admin.query(`insert into app.discovery_sources(id,user_id,adapter_id,module,platform,method,name,scope,simulated,
    catalog_revision,reviewed_at,enabled) values ($1,$2,'lead_evaluation_fixture','facebook','facebook','alert','Group fixture',
    'Fixture',true,repeat('a',64),now(),true)`, [source, owner]);
  await admin.query(`insert into app.leads(id,user_id,module,identity_key,title,excerpt,contact_instruction,
    content_digest,purge_at) values ($1,$2,'facebook',repeat('b',64),'Clinic booking website',
    'LF gagawa ng booking website para sa clinic. Comment only.','public_reply',repeat('c',64),now()+interval '7 days')`,
  [lead, owner]);
  await admin.query(`insert into app.lead_origins(user_id,module,lead_id,source_id,external_key,link,link_digest,content_digest,observed_at)
    values($1,'facebook',$2,$3,repeat('b',64),'https://facebook.example.test/groups/a/posts/1',repeat('d',64),
    repeat('c',64),now())`, [owner, lead, source]);
  const read = async () => (await admin.query("select * from app.leads where id=$1", [lead])).rows[0];
  assert.equal(await createLeadEvaluationWorker(worker)(), true);
  const first = await read();
  assert.equal(first.decision, "matched");
  assert.equal(first.draft_origin, "generated");
  assert.match(first.draft_text, /booking website/);
  assert.ok(first.first_matched_at);

  await admin.query("update app.leads set draft_text='User edited proposal', draft_origin='user' where id=$1", [lead]);
  await admin.query(`insert into app.lead_preferences(user_id,module,filters,version)
    values($1,'facebook','{"exclude":["clinic"]}',2)`, [owner]);
  assert.equal(await createLeadEvaluationWorker(worker)(), true);
  const updated = await read();
  assert.equal(updated.decision, "excluded");
  assert.equal(updated.preference_version, "2");
  assert.equal(updated.draft_text, "User edited proposal");
  assert.deepEqual(updated.first_matched_at, first.first_matched_at);
  await assert.rejects(worker.query("select * from app.cv_versions"), error => error.code === "42501");
  assert.deepEqual((await worker.query("select job_id from app.claim_job('dispatch',90)")).rows, []);
});
