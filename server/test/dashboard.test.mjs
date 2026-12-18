import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";

test("dashboard reconciles local dates, source attribution, simulation and unique digest cards", {
  skip: !process.env.OJT_DASHBOARD_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async t => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: process.env.OJT_DASHBOARD_FIXTURE_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const owner = randomUUID(), other = randomUUID(), rule = randomUUID(), cv = randomUUID();
  const hash = createHash("sha256").update("dashboard fixture").digest();
  const listener = createServer().listen(0, "127.0.0.1");
  t.after(() => Promise.all([admin.end(), pool.end(), new Promise(resolve => listener.close(resolve))]));
  await once(listener, "listening");
  const origin = `http://127.0.0.1:${listener.address().port}`;
  listener.on("request", createApp({ pool, webOrigin: origin, rateStore: { retryAfter: async () => 0 },
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture" } }));
  const request = query => fetch(`${origin}/api/v1/dashboard${query}`, { headers: { Origin: origin } });
  const read = async query => {
    const response = await request(query);
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    return body;
  };
  await admin.query("insert into app.profiles(user_id,time_zone) values($1,'Asia/Manila'),($2,'Asia/Manila')", [owner, other]);
  await admin.query("insert into app.local_workspace(workspace_id) values($1)", [owner]);
  await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Dashboard',array['Intern'],$3)",
    [owner, rule, hash]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1::uuid,$2::uuid,'cv.pdf','application/pdf',
    concat($1,'/cv/',$2,'/original.pdf'),1,$3,$3,'ready','Fixture','{}','fixture')`, [owner, cv, hash]);

  async function source(module, adapter, simulated = false, subject = owner) {
    const method = module === "jobs" ? "api" : "alert";
    return (await admin.query(`insert into app.discovery_sources(user_id,adapter_id,module,platform,method,name,scope,
      simulated,catalog_revision,reviewed_at,enabled,interval_minutes)
      values($1,$2,$3,$3,$4,$2,'Dashboard test board',$5,repeat('a',64),now(),true,$6) returning id`,
    [subject, adapter, module, method, simulated, method === "api" ? 60 : null])).rows[0].id;
  }

  const board = await source("jobs", "dashboard_board");
  const second = await source("jobs", "dashboard_second_board");
  const project = await source("freelancer", "dashboard_projects");
  const projectsOther = await source("freelancer", "dashboard_more_projects");
  const facebook = await source("facebook", "dashboard_group", true);
  const foreign = await source("facebook", "dashboard_other_owner", false, other);
  const previousDay = "2026-12-14T15:59:59.999999Z";
  const start = "2026-12-14T16:00:00.000001Z";
  const end = "2026-12-15T16:00:00Z";

  async function job(title, at, adapters, { submitted = false, observed = false } = {}) {
    const opportunity = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,
      first_seen_at,last_seen_at) values($1,'dashboard',lower($2),'Dashboard',$2,$3,$3) returning id`, [owner, title, at])).rows[0].id;
    const postings = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,
      company,title,description,instructions,content_sha256,first_seen_at,last_seen_at,availability)
      select $1,$2,'employer',a,$2::uuid::text,'Dashboard',$3,'Fixture','{}',$4,$5,$5,'open'
      from unnest($6::text[]) a returning id,adapter_id`, [owner, opportunity, title, hash, at, adapters])).rows;
    if (observed) return;
    return (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,
      cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,created_at,applied_at,derived_status)
      values($1,$2,'dashboard',lower($3),$4,1,$5,$6,'{}','{}','{}','fixture',80,$7,$8,$9,$10) returning id`,
    [owner, opportunity, title, rule, cv, postings.find(posting => posting.adapter_id === adapters[0]).id,
      submitted ? "portal_submitted" : "portal_ready", at, submitted ? at : null, submitted ? "applied" : "prospect"])).rows[0].id;
  }

  async function lead(module, title, sources, state, at = start, subject = owner) {
    const identity = createHash("sha256").update(title).digest("hex");
    const { rows: [{ id }] } = await admin.query(`insert into app.leads(user_id,module,identity_key,title,decision,state,
      first_seen_at,last_seen_at,first_matched_at,action_at,follow_up_at,purge_at)
      values($1,$2,$3,$4,'matched',$5,$6,$6,$6,$6,now()-interval '1 day',now()+interval '30 days') returning id`,
    [subject, module, identity, title, state, at]);
    for (const [index, source] of sources.entries()) {
      const key = createHash("sha256").update(title + index).digest("hex");
      await admin.query(`insert into app.lead_origins(user_id,module,lead_id,source_id,external_key,link,link_digest,content_digest,observed_at,created_at)
        values($1,$2,$3,$4,$5,'https://fixture.example.test/', $6,$6,$7,$7)`, [subject, module, id, source, key, identity, at]);
    }
    return id;
  }

  const application = await job("Qualified", start, ["dashboard_board", "dashboard_second_board"], { submitted: true });
  await job("Just observed", start, ["dashboard_board"], { observed: true });
  await job("Yesterday", previousDay, ["dashboard_board"]);
  await job("Next day", end, ["dashboard_board"]);
  await job("Fixture", "2026-12-14T16:00:00.000002Z", ["fixture_linkedin"], { submitted: true });
  const bid = await lead("freelancer", "Web project", [project, project, projectsOther], "bid_submitted");
  const contact = await lead("facebook", "Client", [facebook], "contacted");
  await lead("facebook", "Foreign", [foreign], "contacted", start, other);
  await admin.query(`insert into app.discovery_runs(user_id,source_id,source_revision,run_key,status,finished_at,delivered_at,incomplete_count)
    values($1,$2,1,'limited','partial',now(),$4,2),($1,$3,1,'empty','completed',now(),null,0)`, [owner, project, second, start]);

  const day = "?date=2026-12-15";
  const view = await read(day);
  const currentDay = (await admin.query("select to_char(now() at time zone 'Asia/Manila','YYYY-MM-DD') as date")).rows[0].date;
  assert.equal((await read("")).date, currentDay);
  assert.equal(view.time_zone, "Asia/Manila");
  assert.equal(view.counts.jobs.live.observed, 2);
  assert.equal(view.counts.jobs.live.matched, 1);
  assert.equal(view.counts.jobs.live.actions, 1);
  assert.equal(view.counts.jobs.simulated.actions, 1);
  assert.equal(view.counts.freelancer.live.matched, 1);
  assert.equal(view.counts.freelancer.live.actions, 1);
  assert.equal(view.counts.freelancer.live.incomplete, 2);
  assert.equal(view.counts.freelancer.live.due, 1);
  assert.equal(view.counts.facebook.live.actions, 0);
  assert.equal(view.counts.facebook.simulated.actions, 1);
  assert.equal(view.items.length, 4);
  assert.ok(view.items.find(item => item.entity_id === contact)?.simulated);
  assert.equal(view.items.find(item => item.entity_id === application)?.source_names.length, 2);
  assert.equal(view.sources.find(item => item.id === project)?.coverage, "limited");
  assert.equal(view.sources.find(item => item.id === second)?.empty_result, true);
  assert.ok(!view.sources.some(item => item.id === foreign));
  assert.equal((await read(`${day}&source_id=${second}`)).counts.jobs.live.observed, 1);
  assert.equal((await read(`${day}&source_id=${project}`)).items[0].entity_id, bid);
  assert.equal((await request(`${day}&module=facebook&source_id=${board}`)).status, 422);
  assert.equal((await request(`${day}&source_id=${foreign}`)).status, 422);
  assert.equal((await request("?date=2026-02-30")).status, 422);
  const first = await read(day + "&limit=1");
  assert.ok(first.next_cursor);
  assert.deepEqual(first.counts, view.counts);
  const next = await read(day + "&cursor=" + first.next_cursor);
  assert.deepEqual([...first.items, ...next.items], view.items);
  assert.equal((await request(day + "&module=jobs&cursor=" + first.next_cursor)).status, 400);
  assert.equal((await request(day + "&cursor=malformed")).status, 400);

  await admin.query("update app.profiles set time_zone='UTC' where user_id=$1", [owner]);
  assert.equal((await request(day + "&cursor=" + first.next_cursor)).status, 400);
  assert.ok((await read(day)).items.some(item => item.title === "Dashboard · Next day"));
  assert.ok(!(await read(day)).items.some(item => item.entity_id === application));

  await admin.query("update app.leads set purge_at=now()-interval '1 second' where id=$1", [contact]);
  assert.equal((await read("?date=2026-12-14")).counts.facebook.simulated.actions, 0);

  await t.test("discovery ranks vacancies across channels, paginates and acknowledges once without creating applications", async () => {
    const actions = async () => (await admin.query(`select
      (select count(*) from app.applications where user_id=$1) as applications,
      (select count(*) from app.drafts where user_id=$1) as drafts,
      (select count(*) from app.dispatches where user_id=$1) as dispatches`, [owner])).rows[0];
    const before = await actions();
    const discovery = async (path, expected = 200, body) => {
      const response = await fetch(`${origin}/api/v1/discovery/${path}`, {
        headers: { Origin: origin, "content-type": "application/json" },
        method: body ? "PATCH" : "GET", body: body && JSON.stringify(body),
      });
      const result = await response.json();
      assert.equal(response.status, expected, JSON.stringify(result));
      return result;
    };
    await admin.query("update app.profiles set active_cv_version_id=$2,time_zone='Asia/Manila' where user_id=$1", [owner, cv]);
    const { rows: boards } = await admin.query(`insert into app.discovery_sources(user_id,module,adapter_id,platform,
        method,name,scope,simulated,catalog_revision,reviewed_at,enabled,interval_minutes)
      select $1,'jobs',platform||'_'||channel||'_ph',platform,case when channel='web' then 'browser' else 'alert' end,
        platform||' '||channel,'PH jobs',false,repeat('c',64),now(),true,case when channel='web' then 60 end
        from (values ('linkedin'),('jobstreet')) p(platform) cross join (values ('web'),('mail')) m(channel)
      returning id,adapter_id`, [owner]);
    const alert = boards.find(row => row.adapter_id === "linkedin_mail_ph").id;
    await admin.query(`insert into app.job_alert_previews(user_id,source_id,item_key,employer,title,link,received_at,purge_at)
      values ($1,$2,repeat('a',64),'Partial','React Developer','https://www.linkedin.com/jobs/view/99',now(),now()+interval '6 days')`,
    [owner, alert]);
    await admin.query(`with role as (
      insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      values($1,'example','developer','Example','Web Developer',$2,now()) returning id
    )
    insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,listing_url,company,title,
      description,work_mode,location,content_sha256,instructions,first_seen_at,last_seen_at,availability,expires_at)
    select $1,role.id,platform,adapter,ext,link,'Example','Web Developer','Part-time using TypeScript','remote',
      'Angeles City',$3,'{}',$2,now(),'open',case when ext='30' then now()-interval '1 minute' end
    from role cross join (values
      ('linkedin','linkedin_web_ph','10','https://www.linkedin.com/jobs/view/10'),
      ('linkedin','linkedin_mail_ph','10','https://www.linkedin.com/jobs/view/10'),
      ('jobstreet','jobstreet_web_ph','20','https://ph.jobstreet.com/job/20'),
      ('jobstreet','jobstreet_web_ph','30','https://ph.jobstreet.com/job/30')
    ) b(platform,adapter,ext,link)`, [owner, start, hash]);
    await admin.query(`update app.discovery_job_matches set score=90,status='qualified',reason='meets_criteria',
      cv_version_id=$2,rule_id=$3,rule_version=1,notice_at=now(),rules_digest=md5($3::uuid::text||':1'),
      evidence='{"policy_version":"ph-remote-part-time-web-v1","matched_skills":["TypeScript"],"flexible":true}'
      where user_id=$1`, [owner, cv, rule]);
    await admin.query(`insert into app.discovery_job_assessments(user_id,match_id,digest,selection_hash,recommendation,assessment)
      select user_id,id,digest,repeat('a',64),'recommend',
        '{"recommendation":"recommend","summary":"Strong fit","gaps":"None","concerns":"None","matches":[]}'
      from app.discovery_job_matches where user_id=$1 and listing_url like '%/10'`, [owner]);
    const view = await read(day + "&module=jobs");
    assert.deepEqual(view.discovery, { retained: 4, first_seen: 3, qualified: 2, recommended: 1, pending: 1,
      duplicates: 1, incomplete: 1, expired: 1, unread: 2 });
    assert.equal((await read(day + "&module=jobs&source_id=" + alert)).discovery.retained, 2);
    const list = await discovery("jobs");
    assert.equal(list.items.length, 4);
    const [top, pending] = list.items;
    assert.equal(top.listing_url, "https://www.linkedin.com/jobs/view/10");
    assert.deepEqual(top.methods, ["alert", "browser"]);
    assert.equal(top.ai_state, "recommend");
    assert.equal(pending.ai_state, "pending");
    assert.equal((await discovery("jobs?sort=ai")).items[0].id, pending.id);
    const detail = await discovery("jobs/" + top.id);
    assert.equal(detail.possible_duplicate, true);
    assert.equal(detail.assessment.summary, "Strong fit");
    assert.equal(detail.read_at, null);
    assert.ok(!("cv_version_id" in detail || "digest" in detail || "instructions" in detail));
    const scoped = await discovery("jobs?platform=linkedin&method=alert&work_mode=remote&employment_type=part_time"
      + "&verification=verified&status=qualified&q=typesCRIPT&min_score=90&date=2026-12-15&ai_state=recommend");
    assert.deepEqual(scoped.items, [top]);
    const partial = await discovery("jobs?status=incomplete");
    assert.equal(partial.items[0].score, null);
    assert.equal(partial.items[0].verification, "unverified");
    assert.equal((await discovery("jobs?verification=expired")).items.length, 1);
    for (const sort of ["rank", "score", "date", "company", "title", "ai"]) {
      const first = await discovery(`jobs?sort=${sort}&limit=2`);
      assert.ok(first.next_cursor);
      const rest = await discovery(`jobs?sort=${sort}&cursor=${first.next_cursor}`);
      assert.deepEqual([...first.items, ...rest.items], (await discovery("jobs?sort=" + sort)).items);
      await discovery("jobs?platform=linkedin&cursor=" + first.next_cursor, 400);
      await discovery("notices?cursor=" + first.next_cursor, 400);
    }
    await discovery("jobs?unexpected=1", 422);
    await discovery("jobs?date=2026-02-31", 422);
    await discovery("jobs?min_score=101", 422);
    await discovery("jobs?cursor=invalid", 400);
    await discovery("jobs/" + foreign, 404);
    await discovery("notices/" + foreign, 404, { read: true });
    await discovery("notices/" + top.id, 422, { read: false });
    assert.equal((await discovery("notices?unread=true")).items.length, 2);
    const seen = await discovery("notices/" + top.id, 200, { read: true });
    assert.ok(seen.read_at);
    assert.deepEqual(await discovery("notices/" + top.id, 200, { read: true }), seen);
    assert.equal((await discovery("notices?unread=true")).items.length, 1);
    assert.equal((await discovery("notices")).items.length, 2);
    await admin.query("update app.rules set name='Updated dashboard' where user_id=$1", [owner]);
    assert.equal((await discovery("jobs/" + top.id)).assessment, null);
    assert.equal((await discovery("notices")).items.length, 0);
    assert.equal((await read("?module=jobs")).discovery.qualified, 0);
    await discovery("notices/" + pending.id, 404, { read: true });
    assert.deepEqual(await actions(), before);
  });
  if (process.env.OJT_DASHBOARD_BENCH === "1") await t.test("first result page stays within budget at 10,000 retained board jobs", async bench => {
    const { rows: [{ id: opportunity }] } = await admin.query(`select id from app.opportunities
      where user_id=$1 and company_normalized='example'`, [owner]);
    await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,listing_url,
        company,title,description,work_mode,location,content_sha256,instructions,first_seen_at,last_seen_at,availability)
      select $1,$2,'linkedin','linkedin_web_ph',g::text,'https://www.linkedin.com/jobs/view/'||g,
        'Example','Web Developer','Part-time using TypeScript','remote','Angeles City',$3,'{}',now(),now(),'open'
      from generate_series(1001,11000) g`, [owner, opportunity, hash]);
    await admin.query(`update app.discovery_job_matches set score=90,status='qualified',reason='meets_criteria',
      cv_version_id=$2,rule_id=$3,rule_version=2,notice_at=now(),rules_digest=md5($3::uuid::text||':2'),
      evidence='{"policy_version":"ph-remote-part-time-web-v1","matched_skills":["TypeScript"],"flexible":true}'
      where user_id=$1 and reason='awaiting_evaluation'`, [owner, cv, rule]);
    await admin.query("analyze app.listing_sources; analyze app.discovery_job_matches");
    async function measure(path) {
      const startAt = performance.now();
      const response = await fetch(origin + "/api/v1/" + path);
      const data = await response.json();
      assert.equal(response.status, 200);
      if (path.startsWith("dashboard")) assert.equal(data.discovery.qualified, 10000);
      else {
        assert.equal(data.items.length, 20);
        assert.ok(data.next_cursor);
        assert.equal(data.items[0].status, "qualified");
      }
      return performance.now() - startAt;
    }
    for (const path of ["discovery/jobs", "dashboard?module=jobs"]) {
      await measure(path);
      const samples = [];
      for (let i = 0; i < 20; i++) samples.push(await measure(path));
      const p95 = samples.sort((a, b) => a - b)[18];
      bench.diagnostic(`${path} p95 ${p95.toFixed(1)} ms across 20 HTTP requests`);
      assert.ok(p95 <= 1000);
    }
  });
});
