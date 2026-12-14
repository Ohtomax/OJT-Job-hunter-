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
  for (const { policy } of sources) assert.deepEqual(await readdir(join(root, policy.id)), []);
  assert.equal((await admin.query("select id from app.jobs where user_id=$1 and kind='dispatch'", [owner])).rowCount, 0);
});
