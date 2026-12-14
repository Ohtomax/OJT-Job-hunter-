import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { portalFixture } from "@ojt-job-hunter/domain";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { reserveBrowserSlot } from "../dist/integrations/browser-slot.js";
import { createPortalAssist } from "../dist/modules/applications/portal-assist.js";

test("portal review pins the local owner, version, safe fixture and shared browser slot", {
  skip: !process.env.OJT_PORTAL_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT || !process.env.OJT_FIXTURE_BROWSER
    || process.platform !== "darwin", timeout: 60_000,
}, async t => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: process.env.OJT_PORTAL_FIXTURE_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const portal = createPortalAssist(pool, { executable: process.env.OJT_FIXTURE_BROWSER });
  const owner = randomUUID(), other = randomUUID(), rule = randomUUID(), cv = randomUUID();
  const hash = createHash("sha256").update("synthetic portal").digest();
  const listener = createServer().listen(0, "127.0.0.1");
  t.after(async () => {
    await portal.shutdown();
    await Promise.all([admin.end(), pool.end(), new Promise(resolve => listener.close(resolve))]);
  });
  await once(listener, "listening");
  const origin = `http://127.0.0.1:${listener.address().port}`;
  listener.on("request", createApp({ pool, webOrigin: origin, rateStore: { retryAfter: async () => 0 },
    cvStorage: async () => assert.fail("Review must not open private candidate storage."),
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture", portalAssist: portal } }));
  const request = (path, method = "GET", body) => fetch(`${origin}/api/v1/applications${path}`, {
    method, headers: { Origin: origin, ...(body && { "Content-Type": "application/json" }) },
    body: body && JSON.stringify(body),
  });
  await admin.query("insert into app.profiles(user_id) values($1),($2)", [owner, other]);
  await admin.query("insert into app.local_workspace(workspace_id) values($1)", [owner]);
  await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Portal',array['Intern'],$3)",
    [owner, rule, hash]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1::uuid,$2::uuid,'private-test-cv.pdf','application/pdf',
    concat($1,'/cv/',$2,'/original.pdf'),1,$3,$3,'ready','Synthetic CV','{}','fixture')`, [owner, cv, hash]);
  await admin.query(`insert into app.discovery_sources(user_id,adapter_id,module,platform,method,name,scope,
    simulated,catalog_revision,reviewed_at,enabled,interval_minutes)
    values($1,$2,'jobs','fixture','browser','Browser test board','Portal fixture',true,repeat('a',64),now(),true,60)`, [owner, portalFixture.adapter]);

  async function application(role, url, answer) {
    const { rows: [{ id: opportunity }] } = await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,
      company,title,first_seen_at,last_seen_at) values($1,'portal fixture',lower($2),'Portal Fixture',$2,now(),now()) returning id`, [owner, role]);
    const { rows: [{ id: source }] } = await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,
      adapter_id,external_key,company,title,description,application_method,portal_url,instructions,content_sha256,first_seen_at,
      last_seen_at,availability) values($1,$2,'fixture',$3,$2::uuid::text,'Portal Fixture',$4,'Use React and TypeScript.',
      'external_portal',$5,$6,$7,now(),now(),'open') returning id`, [owner, opportunity, portalFixture.adapter, role, url,
      { questions: [{ question: portalFixture.question, excerpt: portalFixture.question }] }, hash]);
    const { rows: [{ id }] } = await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,
      rule_id,rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
      values($1,$2,'portal fixture',lower($3),$4,1,$5,$6,'{}','{}','{}','fixture',80,'portal_ready') returning id`, [owner, opportunity, role, rule, cv, source]);
    const draft = randomUUID();
    await admin.query(`insert into app.drafts(user_id,id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
      cover_letter_text,portal_answers,claim_citations,review_flags,created_by) values($1,$2,$3,1,$4,$5,'{}','fixture',
      'Synthetic cover letter',$6,'[]','{}','worker')`,
    [owner, draft, id, cv, source, JSON.stringify([{ question: portalFixture.question, answer }])]);
    const { rows: [{ version }] } = await admin.query("update app.applications set current_draft_id=$2 where id=$1 returning version", [id, draft]);
    return { id, source, draft_id: draft, expected_version: Number(version) };
  }

  const clean = await application("Web development", portalFixture.url, portalFixture.options[0]);
  const missingAnswer = await application("Unknown answer", portalFixture.url, null);
  const unsupported = await application("Real portal address", "https://outside.example.test/form", portalFixture.options[0]);
  const start = ({ id, source: _source, ...body }) => request(`/${id}/portal-assist`, "POST", body);
  assert.equal((await start(missingAnswer)).status, 409);
  assert.equal((await start(unsupported)).status, 409);
  assert.equal((await start({ ...clean, expected_version: 1 })).status, 409);
  assert.equal((await start({ ...clean, draft_id: randomUUID() })).status, 409);
  assert.equal((await start({ ...clean, id: randomUUID() })).status, 404);
  assert.equal((await (await request(`/${clean.id}`)).json()).portal_assist.answer, portalFixture.options[0]);

  const reserved = await reserveBrowserSlot(admin);
  assert.ok(reserved);
  try {
    const busy = await start(clean);
    assert.equal((await busy.json()).error.code, "browser_busy");
  } finally { await reserved.close(); }

  const started = await start(clean);
  const { session_id, expires_at } = await started.json();
  assert.equal(started.status, 202);
  assert.ok(Date.parse(expires_at) - Date.now() <= 600_000);
  assert.equal((await start(clean)).status, 409);
  assert.equal(await reserveBrowserSlot(admin), null);
  const path = `/${clean.id}/portal-assist/${session_id}`;
  assert.equal((await request(`/${unsupported.id}/portal-assist/${session_id}`)).status, 404);
  assert.throws(() => portal.read(other, clean.id, session_id), error => error.status === 404);
  async function waitForPhase(phase) {
    let result;
    for (let attempt = 0; attempt < 75; attempt++) {
      result = await (await request(path)).json();
      if (result.phase === phase) return result;
      if (phase !== "stopped" && result.phase === "stopped") break;
      await delay(200);
    }
    assert.equal(result?.phase, phase, JSON.stringify(result));
  }
  const handoff = await waitForPhase("handoff");
  assert.deepEqual(Object.keys(handoff).sort(), ["expires_at", "phase", "reason"]);
  const automation = await fetch(`${origin}/api/v1/automation`, { headers: { Origin: origin } }).then(result => result.json());
  assert.equal(automation.assisted_browser_active, true);
  assert.deepEqual(automation.active_runs, []);
  await admin.query("update app.listing_sources set availability='closed',version=version+1 where id=$1", [clean.source]);
  assert.equal((await waitForPhase("stopped")).reason, "draft_changed");
  assert.equal((await request(path, "DELETE")).status, 204);
  assert.equal((await request(path)).status, 404);
  await admin.query("update app.listing_sources set availability='open' where id=$1", [clean.source]);
  const reopened = await start(clean);
  assert.equal(reopened.status, 202);
  const next = await reopened.json();
  assert.equal((await request(`/${clean.id}/portal-assist/${next.session_id}`, "DELETE")).status, 204);
  const { rows } = await admin.query("select workflow,applied_at from app.applications where user_id=$1", [owner]);
  assert.ok(rows.every(row => row.workflow === "portal_ready" && row.applied_at === null));
  assert.equal((await admin.query("select id from app.jobs where user_id=$1 and kind='dispatch'", [owner])).rowCount, 0);
});
