import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { createDiscoveryWorker } from "../dist/handlers/discovery-job.js";
import { createQualificationWorker } from "../dist/handlers/qualification-job.js";
import { registerSources, syncSourceCatalog } from "../dist/adapters/source-registry.js";

test("registered discovery schedules fairly, shares equivalent reads, fences writes and keeps a durable cursor", {
  skip: !process.env.OJT_DISCOVERY_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: process.env.OJT_DISCOVERY_FIXTURE_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID();
  const suffix = owner.slice(0, 8);
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  for (const name of ["First search", "Equivalent search"]) {
    await admin.query(`insert into app.rules(user_id,id,name,target_titles,request_digest)
      values ($1,$2,$3,array['Intern'],decode(repeat('00',32),'hex'))`, [owner, randomUUID(), name]);
  }
  const entries = Array.from({ length: 23 }, (_, index) => ({
    id: `source_${suffix}_${index}`, module: "jobs", platform: "synthetic", name: `Fixture board ${index}`,
    scope: "Local fixture", method: "api", simulated: true, parser_version: "test_v1", territory: "PH",
    permission_reference: "Local fixture", reviewed_at: "2025-01-01T00:00:00Z",
    permitted_fields: ["identity", "title", "description", "link"], retention_days: 7, requests_per_minute: 50,
    targets: [{ origin: "https://boards.example.test", path: "/jobs" }],
    links: [{ origin: "https://boards.example.test", path_prefix: "/jobs" }],
  }));
  const requests = [];
  let beforeResponse;
  const registered = registerSources(entries, policy => ({
    id: policy.id,
    platform: policy.platform,
    async fetchPage(_filters, cursor) {
      requests.push([policy.id, cursor]);
      if (beforeResponse) await beforeResponse(policy.id);
      const listing = { listing_id: `${policy.id}-${cursor ?? "first"}`, company: "Fixture board",
        title: "Web Intern", description: "Required skills: TypeScript.", listing_url: "https://boards.example.test/jobs/role",
        listing_is_apply_page: true, requirements: [{ skill: "TypeScript", excerpt: "Required skills: TypeScript." }] };
      return { listings: [listing, listing], nextCursor: cursor ? null : "second" };
    },
  }));
  await syncSourceCatalog(pool, registered);
  const discovery = createDiscoveryWorker(pool, registered.map(entry => entry.adapter));
  assert.equal(await discovery.schedule(), 0);
  await admin.query("update app.discovery_sources set enabled=true where user_id=$1", [owner]);

  assert.equal(await discovery.schedule(), 40);
  assert.equal(await discovery.schedule(), 6);
  assert.equal(await discovery.schedule(), 0);
  const { rows: due } = await admin.query("select next_due_at from app.discovery_sources where user_id=$1", [owner]);
  assert.equal(due.filter(row => row.next_due_at).length, entries.length);

  // Finishing one bounded cycle exercises the same database path used for real boards.
  for (let i = 0; i < entries.length * 4; i += 1) assert.equal(await discovery.runOne(), true);
  assert.equal(await discovery.runOne(), false);
  const { rows: runs } = await admin.query("select * from app.discovery_runs where user_id=$1", [owner]);
  assert.equal(runs.length, 46);
  assert.ok(runs.every(run => run.status === "completed" && run.committed_pages === 2
    && run.accepted_count + run.duplicate_count === 4));
  assert.ok(requests.length < 92, "equivalent rule queries should reuse a bounded page");
  const { rows: checkpoints } = await admin.query("select cursor_value from app.discovery_cursors where user_id=$1", [owner]);
  assert.equal(checkpoints.length, 46);
  assert.ok(checkpoints.every(checkpoint => checkpoint.cursor_value === null));

  const disabledDuringRead = entries[0].id;
  await admin.query("update app.discovery_sources set next_due_at=null where user_id=$1 and adapter_id=$2", [owner, disabledDuringRead]);
  const racing = createDiscoveryWorker(pool, registered.map(entry => entry.adapter));
  assert.equal(await racing.schedule(), 2);
  beforeResponse = id => admin.query("update app.discovery_sources set enabled=false where user_id=$1 and adapter_id=$2", [owner, id]);
  assert.equal(await racing.runOne(), true);
  assert.equal(await racing.runOne(), true);
  const { rows: superseded } = await admin.query("select * from app.discovery_runs where user_id=$1 and status='failed'", [owner]);
  assert.equal(superseded.length, 2);
  assert.ok(superseded.every(run => run.committed_pages === 0 && run.reason === "discovery_admission_changed"));

  const qualify = createQualificationWorker(pool);
  for (let i = 0; i < 100 && await qualify(); i += 1) { /* drain the finite fixture backlog */ }
  assert.equal((await admin.query("select count(*)::int as count from app.applications where user_id=$1", [owner])).rows[0].count, 0);
  const cv = randomUUID();
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,
      request_digest,parse_state,extracted_text,structured_cv,parser_version)
    values ($1::uuid,$2::uuid,'fixture.pdf','application/pdf',$1::uuid::text||'/cv/'||$2::uuid::text||'/original.pdf',
        1,decode(repeat('ab',32),'hex'),decode(repeat('ab',32),'hex'),'ready','TypeScript',$3,'fixture')`,
  [owner, cv, { skills: [{ name: "TypeScript", reference: "skill-1" }] }]);
  await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1", [owner, cv]);
  const { rows: evaluations } = await admin.query(
    "select id from app.jobs where user_id=$1 and kind='evaluate' and dedupe_key like 'cv-recheck:%'", [owner],
  );
  assert.equal(evaluations.length, 1);
  assert.equal(await qualify(), true);
  const { rows: applications } = await admin.query("select cv_version_id,match_score from app.applications where user_id=$1", [owner]);
  assert.deepEqual(applications, [{ cv_version_id: cv, match_score: 100 }]);
  const { rows: sends } = await admin.query("select id from app.dispatches where user_id=$1", [owner]);
  assert.deepEqual(sends, []);
});
