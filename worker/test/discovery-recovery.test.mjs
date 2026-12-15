import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import pg from "pg";
import { createApp } from "../../server/dist/http/app.js";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { registerSources, syncSourceCatalog } from "../dist/adapters/source-registry.js";
import { createAlertIntakeWorker } from "../dist/handlers/alert-intake-job.js";
import { createDiscoveryWorker } from "../dist/handlers/discovery-job.js";
import { createLeadEvaluationWorker } from "../dist/handlers/lead-evaluation-job.js";

const produce = promisify(execFile);
const producer = fileURLToPath(new URL("./fixtures/deliver-notifications.mjs", import.meta.url));

test("disabling and reopening discovery preserves accepted records and leaves unrelated sources independent", {
  skip: !process.env.OJT_RECOVERY_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async t => {
  const database = process.env.OJT_RECOVERY_FIXTURE_DB;
  assert.match(database, /^qa_[a-z0-9_]+$/);
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const api = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const discovery = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  const evaluation = new pg.Pool({ ...config, user: "ojt_lead_evaluation_fixture" });
  const root = await mkdtemp(join(await realpath(tmpdir()), "ojt-discovery-recovery-"));
  const servers = [];
  t.after(() => Promise.all([admin.end(), api.end(), discovery.end(), intake.end(), evaluation.end(),
    rm(root, { recursive: true, force: true }), ...servers.map(server => new Promise(resolve => server.close(resolve)))]));
  const { rows: [{ workspace_id: owner }] } = await admin.query("select workspace_id from app.local_workspace");
  let reads = 0;
  const [board] = registerSources([{
    id: "rehearsal_board", module: "jobs", method: "api", platform: "fixture", name: "Rehearsal board",
    simulated: true, scope: "Synthetic recovery test", retention_days: 7, parser_version: "v1", territory: "PH",
    permission_reference: "Synthetic rehearsal", reviewed_at: "2026-12-15T00:00:00+08:00",
    permitted_fields: ["identity", "title", "description", "link"], requests_per_minute: 5,
    targets: [{ origin: "https://rehearsal.example.test", path: "/jobs" }],
    links: [{ origin: "https://rehearsal.example.test", path_prefix: "/jobs" }],
  }], policy => ({ id: policy.id, platform: policy.platform, async fetchPage() {
    reads++;
    return { listings: [], nextCursor: null };
  } }));
  const alerts = alertSources().filter(({ policy }) => policy.module !== "jobs");
  await syncSourceCatalog(discovery, [board, ...alerts]);

  async function open(restoreHold = false) {
    const server = createServer().listen(0, "127.0.0.1");
    servers.push(server);
    await once(server, "listening");
    const origin = `http://127.0.0.1:${server.address().port}`;
    server.on("request", createApp({ pool: api, webOrigin: origin, rateStore: { retryAfter: async () => 0 },
      local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture", discoveryRestoreHold: restoreHold } }));
    return (path, body) => fetch(`${origin}/api/v1${path}`, {
      method: body ? "PATCH" : "GET", headers: body ? { "Content-Type": "application/json", Origin: origin } : {},
      body: body && JSON.stringify(body),
    });
  }
  const request = await open();
  const read = async (path, call = request) => {
    const response = await call(path);
    assert.equal(response.status, 200);
    return response.json();
  };
  const grid = await read("/applications");
  const applied = grid.items.find(item => item.workflow_state === "portal_submitted");
  assert.ok(applied, "Run the disposable local acceptance workflow before rehearsing restart.");
  const initial = await read(`/applications/${applied.id}`);
  const { items: sources } = await read("/discovery/sources");
  const boardSource = sources.find(source => source.name === "Rehearsal board");
  const freelancer = sources.find(source => source.module === "freelancer");
  const facebook = sources.find(source => source.module === "facebook");
  async function setSource(source, enabled) {
    const response = await request(`/discovery/sources/${source.id}`, { expected_version: source.version, enabled });
    const saved = await response.json();
    assert.equal(response.status, 200, JSON.stringify(saved.error));
    return saved;
  }
  const activeBoard = await setSource(boardSource, true);
  const activeFreelancer = await setSource(freelancer, true);
  const runner = () => createDiscoveryWorker(discovery, [board.adapter]);
  assert.equal(await runner().schedule(), 1);
  assert.equal(await runner().runOne(), true);
  assert.equal(reads, 1);
  const disabledBoard = await setSource(activeBoard, false);
  assert.equal(await runner().schedule(), 0);
  assert.equal(await runner().runOne(), false);
  assert.equal(reads, 1);
  assert.equal((await read(`/discovery/sources/${boardSource.id}/runs`)).items[0].status, "completed");

  const match = createLeadEvaluationWorker(evaluation);
  const deliver = () => produce(process.execPath, [producer, root, randomUUID(), "usable"], { env: {} });
  await deliver();
  assert.equal(await createAlertIntakeWorker(intake, root, alerts)(), true);
  assert.equal(await match(), true);
  const { items: [project] } = await read("/leads?module=freelancer");
  assert.ok(project);
  const disabledFreelancer = await setSource(activeFreelancer, false);
  await setSource(facebook, true);
  await deliver();
  const activeIntake = createAlertIntakeWorker(intake, root, alerts);
  let accepted = 0;
  while (await activeIntake()) assert.ok(++accepted <= 2);
  assert.ok(accepted >= 1);
  assert.equal(await match(), true);
  assert.equal((await read("/leads?module=facebook")).items.length, 1);
  assert.deepEqual((await read("/leads?module=freelancer")).items.map(lead => lead.id), [project.id]);

  const [firstServer] = servers;
  await new Promise((resolve, reject) => firstServer.close(error => error ? reject(error) : resolve()));
  servers.shift();
  const restored = await open(true);
  for (const source of [disabledBoard, disabledFreelancer]) {
    assert.equal((await restored(`/discovery/sources/${source.id}`, { expected_version: source.version, enabled: true })).status, 409);
  }
  const restoredSources = (await read("/discovery/sources", restored)).items;
  assert.equal(restoredSources.find(source => source.id === facebook.id)?.reason, "restore_hold");
  assert.equal((await read("/automation", restored)).status, "restore_hold");
  assert.equal((await read(`/applications/${applied.id}`, restored)).application.applied_at, initial.application.applied_at);
  assert.equal((await read(`/leads/${project.id}`, restored)).id, project.id);
  assert.ok((await read("/dashboard", restored)).items.some(item => item.entity_id === project.id));
  const dispatches = await admin.query("select count(*)::int as count from app.dispatches where user_id=$1", [owner]);
  assert.equal(dispatches.rows[0].count, 1, "Preserved only the earlier synthetic dispatch");
});
