import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, realpath, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import pg from "pg";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { fingerprintAlert, readAlertSpool } from "../dist/adapters/alert-spool.js";
import { createAlertIntakeWorker } from "../dist/handlers/alert-intake-job.js";
import { createLeadEvaluationWorker } from "../dist/handlers/lead-evaluation-job.js";
import { syncSourceCatalog } from "../dist/adapters/source-registry.js";

const sources = alertSources();
const policy = sources[0].policy;

async function setup(context, policyForDelivery = policy) {
  const policy = policyForDelivery;
  const root = await mkdtemp(join(await realpath(tmpdir()), "ojt-notification-test-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const folder = join(root, policy.id);
  await mkdir(folder, { mode: 0o700 });
  async function deliver(delivery, overrides = {}) {
    const fingerprint = fingerprintAlert(policy.id, delivery);
    const path = join(folder, fingerprint + ".json");
    const temporary = join(folder, fingerprint + ".tmp");
    await writeFile(temporary, JSON.stringify({
      version: 1, source: policy.id, delivery_id: delivery, received_at: new Date().toISOString(),
      provenance: { rule: policy.alert_channel.rule, authenticated_sender: policy.alert_channel.sender,
        template: policy.alert_channel.template },
      content: "Test delivery", format: "text", ...overrides,
    }), { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
    return path;
  }
  return { root, folder, deliver };
}

test("a scoped handoff accepts atomic deliveries and rejects spoofing, oversized files and expired input", async context => {
  const { root, folder, deliver } = await setup(context);
  await deliver("good");
  await deliver("spoofed", { provenance: { rule: policy.id, authenticated_sender: "unknown@example.test",
    template: policy.alert_channel.template } });
  await deliver("large", { content: "a".repeat(270_000) });
  const expired = await deliver("old");
  const old = new Date(Date.now() - 25 * 60 * 60 * 1_000);
  await utimes(expired, old, old);
  const ignored = join(root, "unrelated");
  await writeFile(ignored, "not a notification", { mode: 0o600 });
  await symlink(ignored, join(folder, `${"e".repeat(64)}.json`));
  await writeFile(join(folder, "delivery.tmp"), "incomplete", { mode: 0o600 });
  const { deliveries } = await readAlertSpool(root, policy);
  assert.equal(deliveries.length, 4);
  assert.deepEqual(deliveries.map(d => d.rejected ?? "accepted").sort(),
    ["accepted", "alert_expired", "alert_invalid", "alert_sender_mismatch"]);
  for (const delivery of deliveries) await delivery.acknowledge();
  assert.deepEqual((await readAlertSpool(root, policy)).deliveries, []);
});

test("a project newsletter survives restart without duplicate matches, site reads or application work", {
  skip: !process.env.OJT_FREELANCER_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const { policy: projects } = sources.find(entry => entry.policy.module === "freelancer");
  const { root, deliver } = await setup(context, projects);
  const config = { database: process.env.OJT_FREELANCER_FIXTURE_DB, host: "127.0.0.1",
    port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const discovery = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  const evaluation = new pg.Pool({ ...config, user: "ojt_lead_evaluation_fixture" });
  context.after(() => Promise.all([admin.end(), discovery.end(), intake.end(), evaluation.end()]));
  context.mock.method(globalThis, "fetch", () => assert.fail("Lead intake must use the local handoff only."));
  const owner = randomUUID();
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  await syncSourceCatalog(discovery, sources);
  await admin.query("update app.discovery_sources set enabled=true where user_id=$1 and adapter_id=$2", [owner, projects.id]);
  const content = [401, 402].map(id => `Title: Build a business website
Description: Need a website with online ordering.
Link: https://freelancer.example.test/projects/web-design/request-${id}
Budget: USD 500–1,200 fixed price`).join("\n---\n");
  await deliver("newsletter1", { content });
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), true);
  const evaluate = createLeadEvaluationWorker(evaluation);
  assert.equal(await evaluate(), true);
  assert.equal(await evaluate(), true);
  await deliver("newsletter2", { content });
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), true);
  assert.equal(await createLeadEvaluationWorker(evaluation)(), false);
  const { rows } = await admin.query(`select decision,first_matched_at,draft_text from app.leads where user_id=$1`, [owner]);
  assert.equal(rows.length, 2);
  assert.ok(rows.every(row => row.decision === "matched" && row.first_matched_at && row.draft_text));
  assert.equal((await admin.query("select sum(duplicate_count)::int as count from app.discovery_runs where user_id=$1", [owner])).rows[0].count, 2);
  assert.deepEqual((await admin.query("select kind from app.jobs where user_id=$1 and kind in ('dispatch','evaluate','check_document')",
    [owner])).rows, []);
});

test("Facebook previews preserve distinct posts, flag similar requests and never browse a group", {
  skip: !process.env.OJT_FACEBOOK_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const { policy: group } = sources.find(entry => entry.policy.module === "facebook");
  const { root, deliver } = await setup(context, group);
  const config = { database: process.env.OJT_FACEBOOK_FIXTURE_DB, host: "127.0.0.1",
    port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const discovery = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  const evaluation = new pg.Pool({ ...config, user: "ojt_lead_evaluation_fixture" });
  context.after(() => Promise.all([admin.end(), discovery.end(), intake.end(), evaluation.end()]));
  context.mock.method(globalThis, "fetch", () => assert.fail("Facebook fixtures must stay within notification intake."));
  const owner = randomUUID();
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  await syncSourceCatalog(discovery, sources);
  await admin.query("update app.discovery_sources set enabled=true where user_id=$1 and adapter_id=$2", [owner, group.id]);
  for (const id of [21, 22]) {
    const content = `Link: https://facebook.example.test/groups/10001/posts/${id}\nPreview: LF gagawa ng booking website para sa clinic. Comment lang.\nBudget: ₱15k–25k`;
    await deliver(`group-post-${id}`, { content });
    assert.equal(await createAlertIntakeWorker(intake, root, sources)(), true);
  }
  const evaluate = createLeadEvaluationWorker(evaluation);
  assert.equal(await evaluate(), true);
  assert.equal(await evaluate(), true);
  const { rows } = await admin.query(`select decision,budget_min::text,budget_max::text,budget_basis,review_flags,
    contact_instruction,draft_text from app.leads where user_id=$1 order by decision`, [owner]);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].decision, "matched");
  assert.match(rows[0].draft_text, /booking website/);
  assert.equal(rows[0].contact_instruction, "public_reply");
  assert.equal(rows[0].budget_min, "15000.0000");
  assert.equal(rows[0].budget_max, "25000.0000");
  assert.equal(rows[0].budget_basis, null);
  assert.equal(rows[1].decision, "review");
  assert.deepEqual(rows[1].review_flags, ["possible_cross_post"]);
  assert.equal(rows[1].draft_text, null);
});

test("the worker acknowledges a receipt only after commit and replay leaves one record", {
  skip: !process.env.OJT_DISCOVERY_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const { root, deliver } = await setup(context);
  const config = { database: process.env.OJT_DISCOVERY_FIXTURE_DB, host: "127.0.0.1",
    port: Number(process.env.OJT_FIXTURE_PG_PORT) };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const discovery = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  const intake = new pg.Pool({ ...config, user: "ojt_alert_intake_fixture" });
  context.after(() => Promise.all([admin.end(), discovery.end(), intake.end()]));
  const owner = randomUUID();
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  await syncSourceCatalog(discovery, sources);
  await deliver("replay");
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), false);
  assert.equal((await readAlertSpool(root, policy)).deliveries.length, 1);
  await admin.query("update app.discovery_sources set enabled=true where user_id=$1 and adapter_id=$2", [owner, policy.id]);
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), true);
  assert.equal((await readAlertSpool(root, policy)).deliveries.length, 0);
  await deliver("replay");
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), false);
  assert.equal((await readAlertSpool(root, policy)).deliveries.length, 0);
  const { rows } = await admin.query("select status,incomplete_count,delivered_at from app.discovery_runs where user_id=$1", [owner]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, "partial");
  assert.equal(rows[0].incomplete_count, 1);
  assert.ok(rows[0].delivered_at);
  await assert.rejects(intake.query("select * from app.cv_versions"), error => error.code === "42501");

  const listing = "https://linkedin.example.test/jobs/view/221";
  const sparse = `Title: Web Intern\nEmployer: Fixture Employer\nListing: ${listing}`;
  await deliver("preview", { content: sparse });
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), true);
  assert.equal((await admin.query("select title from app.job_alert_previews where user_id=$1", [owner])).rows[0].title,
    "Web Intern");
  assert.deepEqual((await admin.query("select id from app.listing_sources where user_id=$1", [owner])).rows, []);
  await deliver("complete", { content: sparse
    + `\nDescription: Requirements: TypeScript and React. Email someone@example.test.\nApply: ${listing}/apply` });
  assert.equal(await createAlertIntakeWorker(intake, root, sources)(), true);
  assert.deepEqual((await admin.query("select id from app.job_alert_previews where user_id=$1", [owner])).rows, []);
  assert.deepEqual((await admin.query(`select application_method,recruiter_email from app.listing_sources
      where user_id=$1`, [owner])).rows, [{ application_method: "external_portal", recruiter_email: null }]);
  assert.equal((await admin.query("select id from app.jobs where user_id=$1 and kind='evaluate'", [owner])).rowCount, 1);
  assert.equal((await admin.query("select id from app.dispatches where user_id=$1", [owner])).rowCount, 0);
});
