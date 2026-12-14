import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { createFixtureFeeds } from "../dist/adapters/fixture-feeds.js";
import { createLicensedFeeds, DiscoveryFeedError } from "../dist/adapters/licensed-json-feed.js";
import { normalizeListings } from "../dist/adapters/discovery-feed.js";
import { createDiscoveryWorker } from "../dist/handlers/discovery-job.js";

const filters = { titles: [], locations: [], workModes: [], requiredKeywords: [], excludedKeywords: [] };

test("a workspace pause prevents new discovery scheduling and claims", async () => {
  let allowed = false;
  const calls = [];
  const worker = createDiscoveryWorker({
    query: async statement => { calls.push(statement); return { rows: [] }; },
  }, createFixtureFeeds(), undefined, async () => allowed);
  assert.equal(await worker.schedule(), 0);
  assert.equal(await worker.runOne(), false);
  assert.deepEqual(calls, []);
  allowed = true;
  await worker.schedule();
  await worker.runOne();
  assert.deepEqual(calls, ["select app.schedule_discovery($1) as count", "select * from app.claim_job('discover',90)"]);
});

test("LinkedIn and JobStreet fixtures preserve methods, attribution, and mandatory instructions", async () => {
  const feeds = createFixtureFeeds();
  assert.deepEqual(feeds.map(feed => feed.platform), ["linkedin", "jobstreet"]);
  for (const feed of feeds) {
    const first = await feed.fetchPage(filters, null);
    const second = await feed.fetchPage(filters, first.nextCursor);
    const [direct, portal] = normalizeListings(feed.platform, [...first.listings, ...second.listings]);
    assert.equal(direct.platform, feed.platform);
    assert.equal(direct.application_method, "direct_email");
    assert.equal(direct.subject_template, "INTERN - [Full Name]");
    assert.equal(direct.cover_letter_required, true);
    assert.equal(portal.platform, feed.platform);
    assert.equal(portal.application_method, "external_portal");
    assert.equal(portal.instructions.questions[0].question, "Share a portfolio link.");
  }
  assert.equal(normalizeListings("linkedin", [{
    listing_id: "missing-apply", company: "Fixture", title: "Intern", description: "Role", portal_url: "javascript:0",
  }])[0].application_method, null);
});

test("a licensed adapter uses the declared origin, denies expired rights, and honors provider backoff", async (context) => {
  const configured = { id: "licensed", platform: "jobstreet", endpoint: "https://partner.example.test/feed",
    allowed_origin: "https://partner.example.test", authorization_record: "fixture permission", rate_key: "provider",
    requests_per_minute: 10 };
  assert.throws(() => createLicensedFeeds({ adapters: [{ ...configured, authorization_record: "" }] }));
  assert.throws(() => createLicensedFeeds({ adapters: [{ ...configured, allowed_origin: "https://other.example.test" }] }));
  let calls = 0;
  context.mock.method(globalThis, "fetch", async (url, config) => {
    calls += 1;
    assert.equal(url.origin, configured.allowed_origin);
    assert.equal(url.searchParams.get("cursor"), "next");
    assert.equal(config.redirect, "error");
    return new Response(null, { status: 429, headers: { "Retry-After": "91" } });
  });
  const [expired] = createLicensedFeeds({ adapters: [{ ...configured, authorization_until: "2000-01-01T00:00:00Z" }] });
  await assert.rejects(expired.fetchPage(filters, "next"), error => error.code === "source_authorization_expired");
  assert.equal(calls, 0);
  const [active] = createLicensedFeeds({ adapters: [configured] });
  await assert.rejects(active.fetchPage(filters, "next"), error => error.retrySeconds === 91);
  assert.equal(calls, 1);
});

test("PostgreSQL feed pages recover from outages, deduplicate replays, and retain a revised listing's application history", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID();
  const rule = randomUUID();
  const cv = randomUUID();
  const adapterId = `test_${owner.slice(0, 12)}`;
  await admin.query("insert into auth.users(id) values ($1)", [owner]);
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query(`insert into app.rules(user_id,id,name,target_titles,request_digest)
    values ($1,$2,'Find interns',array['Intern'],decode(repeat('ab',32),'hex'))`, [owner, rule]);
  const direct = {
    listing_id: "stable-provider-id", company: "Fixture Labs", title: "Software Engineer Intern",
    description: "An internship", recruiter_email: "careers@example.test", subject_template: "INTERN - [Full Name]",
    listing_url: "https://jobs.example.test/1", availability: "open",
  };
  const portal = { ...direct, listing_id: "portal-job", title: "QA Intern", recruiter_email: null,
    portal_url: "https://jobs.example.test/portal" };
  let outcome = "first";
  let limited = true;
  const cursors = [];
  const worker = createDiscoveryWorker(pool, [{
    id: adapterId, platform: "linkedin", budget: { key: "fixture", perMinute: 1 },
    async fetchPage(_filters, cursor) {
      cursors.push(cursor);
      if (outcome === "outage") throw new DiscoveryFeedError("provider_unavailable", 90);
      if (outcome === "portal") return { listings: [portal], nextCursor: null };
      if (outcome === "replacement") return { listings: [{ ...direct, title: "Junior Developer" }], nextCursor: null };
      return { listings: [direct], nextCursor: outcome === "first" ? "of-page-2" : null };
    },
  }], { retryAfter: async () => limited ? 60 : 0 });
  assert.ok(await worker.schedule() > 0);
  const scheduled = (await admin.query(`select payload->>'cycle' as cycle from app.jobs where kind='discover'
    and user_id=$1 and payload->>'adapter_id'=$2`, [owner, adapterId])).rows[0];
  assert.ok(scheduled);
  await worker.schedule();
  assert.equal((await admin.query(`select id from app.jobs where kind='discover' and user_id=$1
    and payload->>'adapter_id'=$2 and payload->>'cycle'=$3`, [owner, adapterId, scheduled.cycle])).rowCount, 1);
  await admin.query(`update app.jobs set state='dead', finished_at=clock_timestamp() where kind='discover'
    and user_id<>$1 and payload->>'adapter_id'=$2`, [owner, adapterId]);
  const jobs = () => admin.query("select kind,state,dedupe_key,attempts from app.jobs where user_id=$1 order by created_at,id", [owner]);
  const readyNow = () => admin.query(
    "update app.jobs set available_at=now()-interval '1 day' where user_id=$1 and state='pending' and kind='discover'", [owner],
  );
  await readyNow();
  assert.equal(await worker.runOne(), true);
  assert.notEqual((await jobs()).rows[0].state, "dead");
  assert.equal((await jobs()).rows[0].attempts, 0);
  assert.equal(cursors.length, 0);
  limited = false;
  await readyNow();
  await worker.runOne();
  const currentCursor = async () => (await admin.query(
    "select cursor_value from app.discovery_cursors where user_id=$1", [owner],
  )).rows[0]?.cursor_value;
  assert.equal(await currentCursor(), "of-page-2");
  let sources = (await admin.query("select * from app.listing_sources where user_id=$1", [owner])).rows;
  assert.equal(sources.length, 1);
  const originalSource = sources[0].id;
  const oldOpportunity = sources[0].opportunity_id;
  outcome = "outage";
  await readyNow();
  await worker.runOne();
  assert.equal(await currentCursor(), "of-page-2");
  outcome = "portal";
  await readyNow();
  await worker.runOne();
  assert.equal(await currentCursor(), null);
  assert.deepEqual(cursors, [null, "of-page-2", "of-page-2"]);

  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,
      request_digest,parse_state,extracted_text,structured_cv,parser_version)
    values ($1::uuid,$2::uuid,'cv.pdf','application/pdf',$1::uuid::text||'/cv/'||$2::uuid::text||'/original.pdf',
       1,decode(repeat('ab',32),'hex'),decode(repeat('ab',32),'hex'),'ready','Fixture','{}','fixture')`, [owner, cv]);
  const application = (await admin.query(`insert into app.applications(
      user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,cv_version_id,
      selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,derived_status,applied_at)
    values ($1,$2,'fixture labs','software engineer intern',$3,1,$4,$5,'{}','{}','{}','fixture',90,'sent','applied',now())
    returning id`, [owner, oldOpportunity, rule, cv, originalSource])).rows[0].id;
  async function nextCycle(cycle) {
    await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values ($1,'discover',$2,$3,now()-interval '1 day',5)`,
    [owner, `test-cycle-${cycle}`, { rule_id: rule, rule_version: 1, adapter_id: adapterId, cycle, page: 0 }]);
    assert.equal(await worker.runOne(), true);
  }
  outcome = "repeat";
  await nextCycle(1);
  assert.equal((await jobs()).rows.filter(job => job.kind === "evaluate").length, 2);
  outcome = "replacement";
  await nextCycle(2);
  sources = (await admin.query(`select s.id,s.title,s.is_current,o.requires_distinct_vacancy_review from app.listing_sources s
      join app.opportunities o on o.id=s.opportunity_id
      where s.user_id=$1 and s.external_key='id:stable-provider-id' order by s.title`, [owner])).rows;
  assert.equal(sources.length, 2);
  assert.equal(sources[0].is_current, true);
  assert.equal(sources[0].requires_distinct_vacancy_review, true);
  assert.equal(sources[1].id, originalSource);
  assert.equal(sources[1].is_current, false);
  const retained = (await admin.query("select id,selected_source_id,workflow from app.applications where user_id=$1", [owner])).rows;
  assert.deepEqual(retained, [{ id: application, selected_source_id: originalSource, workflow: "sent" }]);
});
