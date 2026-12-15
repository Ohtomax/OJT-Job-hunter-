import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { syncSourceCatalog } from "../dist/adapters/source-registry.js";
import { createAlertIntakeWorker } from "../dist/handlers/alert-intake-job.js";
import { createQualificationWorker } from "../dist/handlers/qualification-job.js";

const produce = promisify(execFile);
const producer = fileURLToPath(new URL("./fixtures/deliver-notifications.mjs", import.meta.url));

test("an independent notification rule supplies only scoped events and distinguishes absent, sparse and usable previews", {
  skip: !process.env.OJT_HANDOFF_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async t => {
  const config = { host: "127.0.0.1", database: process.env.OJT_HANDOFF_FIXTURE_DB, port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const discovery = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  const root = await mkdtemp(join(await realpath(tmpdir()), "ojt-handoff-rule-"));
  t.after(() => Promise.all([admin.end(), discovery.end(), intake.end(), rm(root, { recursive: true, force: true })]));
  t.mock.method(globalThis, "fetch", () => assert.fail("Notification intake cannot make a fetch request."));
  const owner = randomUUID();
  const sources = alertSources();
  await admin.query("insert into app.profiles(user_id) values($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values($1)", [owner]);
  const cv = randomUUID();
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,
      request_digest,parse_state,extracted_text,structured_cv,parser_version)
    values ($1::uuid,$2::uuid,'cv.pdf','application/pdf',concat($1,'/cv/',$2,'/original.pdf'),
      1,$3,$3,'ready','React, TypeScript',$4,'fixture')`, [owner, cv, Buffer.alloc(32, 1),
    { skills: [{ name: "React", reference: "line 1" }, { name: "TypeScript", reference: "line 2" }] }]);
  await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1", [owner, cv]);
  await admin.query(`insert into app.rules(user_id,id,name,target_titles,request_digest)
    values($1,$2,'Default threshold',array['Web intern'],$3)`, [owner, randomUUID(), Buffer.alloc(32, 2)]);
  await syncSourceCatalog(discovery, sources);
  await admin.query("update app.discovery_sources set enabled=true where user_id=$1", [owner]);

  async function deliver(scenario) {
    const { stdout, stderr } = await produce(process.execPath, [producer, root, randomUUID(), scenario], { env: {} });
    assert.equal(stdout + stderr, "");
    const consume = createAlertIntakeWorker(intake, root, sources);
    let count = 0;
    while (await consume()) {
      count++;
      assert.ok(count <= sources.length, "At most one receipt per isolated event");
    }
    return count;
  }

  assert.equal(await deliver("absent"), 0);
  assert.equal(await deliver("unrelated"), 0);
  assert.deepEqual(await readdir(root), []);
  const runs = () => admin.query(`select s.platform,r.status,r.delivered_at,r.accepted_count,r.incomplete_count
    from app.discovery_runs r join app.discovery_sources s on r.source_id=s.id
    where r.user_id=$1 order by s.platform,r.started_at`, [owner]).then(result => result.rows);
  assert.deepEqual(await runs(), []);

  assert.equal(await deliver("sparse"), sources.length);
  const sparse = await runs();
  assert.ok(sparse.every(run => run.status === "partial" && run.delivered_at && run.accepted_count === 0 && run.incomplete_count === 1));
  assert.equal(await deliver("usable"), sources.length);
  const saved = (await runs()).filter(run => run.status === "completed");
  assert.deepEqual(saved.map(run => [run.platform, run.accepted_count]),
    [["facebook", 1], ["freelancer", 1], ["jobstreet", 1], ["linkedin", 1]]);
  const qualify = createQualificationWorker(discovery);
  assert.equal(await qualify(), true);
  assert.equal(await qualify(), true);
  assert.equal(await qualify(), false);
  const { rows } = await admin.query("select match_score,cv_version_id from app.applications where user_id=$1", [owner]);
  assert.deepEqual(rows, [{ match_score: 100, cv_version_id: cv }]);
  for (const { policy } of sources) assert.deepEqual(await readdir(join(root, policy.id)), []);
  assert.equal((await admin.query("select id from app.jobs where user_id=$1 and kind='dispatch'", [owner])).rowCount, 0);
});
