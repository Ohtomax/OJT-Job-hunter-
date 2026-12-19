import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import pg from "pg";
import { createApp } from "../../server/dist/http/app.js";
import { createDiscoveryWorker } from "../dist/handlers/discovery-job.js";
import { createQualificationWorker } from "../dist/handlers/qualification-job.js";
import { registerSources, syncSourceCatalog } from "../dist/adapters/source-registry.js";
import { test } from "node:test";
import { jobSearchPages, parseSourceCatalog } from "@ojt-job-hunter/server/source-catalog";
import { createJobSearchAdapter, jobSearchCatalog } from "../dist/adapters/job-search-pages.js";
import { openMacBrowser } from "../dist/adapters/mac-browser.js";
import { normalizeDiscoveryBatch } from "../dist/adapters/discovery-feed.js";
import { DiscoveryFeedError } from "../dist/adapters/licensed-json-feed.js";

const controls = { mode: "background", attach() {} };
const policies = parseSourceCatalog(jobSearchCatalog);
const jobstreet = id => `<article data-job-id="${id}"><a data-automation="jobTitle" href="/job/${id}?ref=ad">Web Developer</a>
  <a data-automation="jobCompany">Example</a><span data-automation="jobLocation">Manila</span></article>`;
const detail = '<div data-automation="job-detail-work-type">Part time</div><div data-automation="jobAdDetails">Required skills: React and TypeScript.</div>';
const scan = (policy, read, signal) => createJobSearchAdapter(policy,read).fetchPage({},null,signal,controls);
const onMac = { skip: process.platform !== "darwin" };

test("search policies bind identity, index, job paths and request budget", () => {
  for (const p of policies) {
    for (const patch of [{ targets: [{origin:p.targets[0].origin,path:"/other"}] }, { requests_per_minute:99 },
      { links: [{origin:"https://others.example.org",path_prefix:"/job"}] },{platform:"other"}]) {
      assert.throws(() => parseSourceCatalog([{...p,...patch}]));
    }
  }
});

test("LinkedIn reads the fixed search and one canonical detail without cookies, assets or extra destinations", onMac, async () => {
  const urls = [];
  const card = url => `<li class="base-search-card"><a class="base-card__full-link" href="${url}"></a>
    <h3 class="base-search-card__title">Part-time Web Developer</h3><h4 class="base-search-card__subtitle">Example</h4></li>`;
  const page = await scan(policies[0], async (_,url) => {
    urls.push(url.href);
    if(url.href===jobSearchPages[0].index) return `<input type="password"><script src="/jobs/search/"></script><ul class="jobs-search__results-list">
      ${card("https://www.linkedin.com/jobs/view/dev-123?tracking=abc")}${card("/jobs/view/123")}
      ${card("https://evil.example.org/jobs/view/567")}${card("/jobs/view/456/other")}</ul>`;
    return '<div class="show-more-less-html__markup">Required skills: React. Contact recruiter@example.test.</div>';
  });
  assert.deepEqual(urls,[jobSearchPages[0].index,"https://www.linkedin.com/jobs/view/123"]);
  const batch = normalizeDiscoveryBatch("linkedin",page.listings);
  assert.equal(batch.observations.length,1);
  const [item] = batch.observations;
  assert.equal(item.application_method,"external_portal");
  assert.equal(item.portal_url,urls[1]);
  assert.equal(item.recruiter_email,null);
  assert.doesNotMatch(item.description,/@/);
});

test("LinkedIn preserves completed detail reads and makes no further reads after a 429", onMac, async () => {
  const reads = [];
  const policy = policies.find(row => row.platform === "linkedin");
  const index = jobSearchPages.find(row => row.platform === "linkedin").index;
  const cards = [11,12,13].map(id => `<li class="base-search-card"><a class="base-card__full-link" href="/jobs/view/${id}"></a>
    <h3 class="base-search-card__title">Part-time Web Developer</h3><h4 class="base-search-card__subtitle">Example</h4></li>`).join("");
  const page = await scan(policy,async (_,url) => {
    reads.push(url.href);
    if (url.href === index) return `<ul class="jobs-search__results-list">${cards}</ul>`;
    if (url.pathname.endsWith("/11")) return '<div class="show-more-less-html__markup">Required skills: React. Remote in the Philippines.</div>';
    const error = new DiscoveryFeedError("provider_throttled",10800);
    error.httpStatus = 429;
    throw error;
  });
  assert.deepEqual(reads,[index,"https://www.linkedin.com/jobs/view/11","https://www.linkedin.com/jobs/view/12"]);
  assert.deepEqual(page.listings.map(item=>item.listing_id),["11"]);
  assert.equal(page.providerRetrySeconds,10800);
  assert.equal(page.diagnostics.http_status,429);
});

test("a 429 on the search page retains no jobs and reports the provider delay", onMac, async () => {
  const policy = policies.find(row=>row.platform === "linkedin");
  let reads = 0;
  const page = await scan(policy,async () => {
    reads++;
    const error = new DiscoveryFeedError("provider_throttled",60);
    error.httpStatus = 429;
    throw error;
  });
  assert.equal(reads,1);
  assert.deepEqual(page.listings,[]);
  assert.equal(page.providerRetrySeconds,60);
  assert.equal(page.diagnostics.stage,"index_read");
});

test("JobStreet limits detail reads, validates attribution and part-time evidence, and preserves descriptions", onMac, async () => {
  let calls = 0;
  const result=await scan(policies[1],async (_,url) => {
    calls++;
    if(calls===1) return Array.from({length:11},(_,i)=>jobstreet(i+1)).join("");
    if(url.pathname==="/job/1")return detail.replace("Part time","Full time");
    if(url.pathname==="/job/2")return '<link rel="canonical" href="https://ph.jobstreet.com/job/444">'+detail;
    if(url.pathname==="/job/3")return '<div data-automation="expiredJob"></div>';
    return detail;
  });
  assert.equal(calls,9);
  const open = result.listings.filter(item => item.availability === "open");
  assert.equal(open.length,5);
  assert.match(open[0].description,/Part time\nRequired skills: React and TypeScript/);
  assert.deepEqual(result.listings.filter(item => item.availability === "closed").map(item => item.listing_id), ["3"]);
  assert.equal(result.diagnostics.skipped,1);
});

test("empty results, unknown layouts, cancellation, login and security checks are distinct", onMac, async () => {
  const policy=policies[1];
  const empty=await scan(policy,async()=>'<div data-automation="noResults"></div>');
  assert.equal(empty.listings.length,0);
  for(const [html,code] of [['<main>changed</main>','browser_layout_unavailable'],
    ['<input type="password">','browser_login_required'],
    ['<title>Sign in</title>'+jobstreet(42),'browser_login_required'],['<title>Security check</title>','browser_challenge']]){
    await assert.rejects(scan(policy,async()=>html),{code});
  }
  await assert.rejects(scan(policy,assert.fail,AbortSignal.abort()),{name:"AbortError"});
});

test("board controls, shared schedule, blocked source, CV qualification, previews and duplicate checks", {
  skip: process.platform !== "darwin" || !process.env.OJT_BOARD_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
    database: process.env.OJT_BOARD_FIXTURE_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID();
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values ($1)", [owner]);
  for (const name of ["First search", "Equivalent search"]) {
    await admin.query(`insert into app.rules(user_id,id,name,target_titles,request_digest)
      values ($1,$2,$3,array['Web Developer'],decode(repeat('00',32),'hex'))`, [owner, randomUUID(), name]);
  }
  const cv = randomUUID();
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,
      request_digest,parse_state,extracted_text,structured_cv,parser_version)
    values ($1::uuid,$2::uuid,'fixture.pdf','application/pdf',$1::uuid::text||'/cv/'||$2::uuid::text||'/original.pdf',
        1,decode(repeat('ab',32),'hex'),decode(repeat('ab',32),'hex'),'ready','TypeScript',$3,'fixture')`,
  [owner, cv, { skills: [{ name: "React", reference: "skill-2" }, { name: "TypeScript", reference: "skill-1" }] }]);
  await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1", [owner, cv]);
  const sources = registerSources(jobSearchCatalog, policy => createJobSearchAdapter(policy, async (_, url) => {
    if (policy.platform === "linkedin") return '<input type="password">';
    return url.pathname.startsWith("/job/") ? detail : jobstreet(123).replace("Manila", "Manila (Remote)");
  }));
  await syncSourceCatalog(pool, sources);
  const worker = createDiscoveryWorker(pool, sources.map(source => source.adapter), { retryAfter: async () => 0 });
  const api = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const server = createServer();
  context.after(async () => {
    await new Promise(resolve => server.close(resolve));
    await api.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const webOrigin = `http://127.0.0.1:${server.address().port}`;
  const assessments = [];
  const chatgptPlan = {
    connected: id => id === owner,
    generate: async (_,instructions,input) => {
      assessments.push(input);
      return '{"recommendation":"recommend","matches":[0],"concerns":[]}';
    },
    search: async () => { throw new Error("Web search is off in this session"); },
  };
  server.on("request", createApp({ pool: api, webOrigin, rateStore: { retryAfter: async () => 0 },
    chatgptPlan,
    local: { workspaceId: owner, frontend: ".", ready: async () => {}, gmailMode: "fixture" } }));
  const call = (path, method = "GET", body, origin = webOrigin) => fetch(`${webOrigin}/api/v1${path}`, {
    method, headers: { Origin: origin, ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body && JSON.stringify(body),
  });
  const list = async () => (await (await call("/discovery/sources?module=jobs")).json()).items;
  assert.equal(await worker.schedule(), 0);
  const boards = await list();
  assert.equal(boards.length, 2);
  assert.deepEqual(boards.map(row => row.search_url).sort(), jobSearchPages.map(board => board.index).sort());
  for (const board of boards) {
    const path = "/discovery/sources/" + board.id;
    const body = { expected_version: board.version, enabled: true };
    assert.equal((await call(path, "PATCH", body)).status, 422);
    assert.equal((await call(path, "PATCH", { ...body, authorized: true })).status, 200);
  }
  assert.equal(await worker.schedule(), 2);
  assert.equal(await worker.runOne(), true);
  assert.equal(await worker.runOne(), true);
  const results = await list();
  const blocked = results.find(board => board.name.startsWith("LinkedIn"));
  const scanned = results.find(board => board.name.startsWith("JobStreet"));
  assert.equal(blocked.health, "blocked", JSON.stringify(blocked));
  assert.equal(blocked.operating_state, "blocked");
  assert.equal(blocked.reason, "browser_login_required");
  assert.equal(blocked.diagnostics.stage, "index_cards");
  assert.equal(blocked.diagnostics.http_status, 200);
  assert.equal(blocked.next_check_at, null);
  const edit = { expected_version: blocked.version, interval_minutes: 120 };
  assert.equal((await call("/discovery/sources/" + blocked.id, "PATCH", edit)).status, 409);
  assert.equal(scanned.health, "ready", JSON.stringify(scanned));
  assert.equal(scanned.operating_state, "scheduled");
  assert.equal(scanned.diagnostics.stage, "complete");
  assert.equal(scanned.diagnostics.details, 1);
  assert.equal(scanned.discovered_count, 1);
  assert.ok(scanned.last_listing_at);
  const previews = await call("/discovery/sources/" + scanned.id + "/previews");
  assert.equal(previews.status, 200);
  assert.deepEqual((await previews.json()).items.map(row => row.link), ["https://ph.jobstreet.com/job/123"]);
  await admin.query("update app.discovery_sources set next_due_at=null where user_id=$1", [owner]);
  assert.equal(await worker.schedule(), 1);
  assert.equal(await worker.runOne(), true);
  const qualify = createQualificationWorker(pool);
  for (let i = 0; i < 10 && await qualify(); i++) { /* drain both rules */ }
  assert.equal((await admin.query("select * from app.opportunities where user_id=$1", [owner])).rowCount, 1);
  const { rows: applications } = await admin.query("select cv_version_id,match_score from app.applications where user_id=$1", [owner]);
  assert.deepEqual(applications, []);
  assert.deepEqual((await admin.query(`select cv_version_id,score,eligible,notice_at is not null as notified,duplicate_count
    from app.discovery_job_decisions where user_id=$1`, [owner])).rows,
  [{ cv_version_id: cv, score: 100, eligible: true, notified: true, duplicate_count: 1 }]);
  const agent = "/discovery/job-analysis";
  const {rows:[{rule_id:rule}]} = await admin.query("select rule_id from app.discovery_job_decisions where user_id=$1",[owner]);
  const consent = {rule,cv,version:1,web:false,include_targets:false,sharing:true,prepare_letters:true,
    analyses:2,hours:1,evidence:["My CV lists React"]};
  assert.equal((await call(agent,"POST",{...consent,sending:true})).status,422);
  assert.equal((await call(agent,"POST",consent)).status,200);
  assert.equal((await call("/job-ai","POST",{})).status,409);
  let item;
  for (let attempt=0; attempt<40; attempt++) {
    const jobs = await (await call("/discovery/jobs")).json();
    assert.equal(jobs.items.length,1);
    item = jobs.items[0];
    if (item.ai_state === "recommend") break;
    await new Promise(resolve=>setTimeout(resolve,100));
  }
  assert.equal(item.ai_state,"recommend");
  assert.equal(item.listing_url,"https://ph.jobstreet.com/job/123");
  assert.equal(assessments.length,1);
  assert.equal(assessments[0].pairs.length,1);
  assert.equal(assessments[0].pairs[0].evidence,"My CV lists React");
  const letters = "/discovery/job-letters";
  const { items:[letter] } = await (await call(letters)).json();
  assert.equal(letter.id,item.id);
  assert.equal(letter.url,item.listing_url);
  assert.match(letter.letter,/My CV lists React\./);
  assert.doesNotMatch(letter.letter,/TypeScript/);
  assert.deepEqual(await (await call(letters+"/"+item.id)).json(),letter);
  assert.equal((await call(letters+"/invalid")).status,404);
  const notices = await (await call("/discovery/notices")).json();
  assert.equal(notices.items.length,1);
  assert.equal(notices.items[0].id,item.id);
  const status = await (await call("/automation")).json();
  assert.equal((await call("/automation","PATCH",{expected_version:status.version,discovery_paused:true})).status,200);
  assert.equal((await (await call(agent)).json()).state,"paused");
  assert.equal((await call(letters+"/"+item.id)).status,404);
  assert.deepEqual((await (await call(letters)).json()).items,[]);
  assert.equal((await call(agent,"POST",consent)).status,409);
  assert.equal((await admin.query("select * from app.applications where user_id=$1",[owner])).rowCount,0);
  assert.equal((await admin.query("select * from app.drafts where user_id=$1",[owner])).rowCount,0);
  const { rows: sends } = await admin.query("select id from app.dispatches where user_id=$1", [owner]);
  assert.deepEqual(sends, []);
});

test("visible Chrome visits admitted public details once and denies page-directed traffic", onMac, async () => {
  const reads = [], visited = [];
  const adapter = createJobSearchAdapter(policies[1], async (_, url) => {
    reads.push(url.href);
    if (reads.length === 1) return jobstreet(31) + jobstreet(32);
    return detail + '<script>location.href="https://external.example.test/"</script><img src="/job/99">';
  }, async mode => {
    assert.equal(mode, "visible");
    const session = await openMacBrowser(mode,process.env.OJT_FIXTURE_BROWSER);
    session.browser.on("context", context => context.on("page", page => page.on("framenavigated", frame => {
      if (frame === page.mainFrame()) visited.push(frame.url());
    })));
    return session;
  });
  const page = await adapter.fetchPage({},null,undefined,{ mode: "visible", attach() {} });
  assert.equal(page.listings.length,2);
  assert.deepEqual(reads,[jobSearchPages[1].index,"https://ph.jobstreet.com/job/31","https://ph.jobstreet.com/job/32"]);
  assert.deepEqual(visited,reads);
});
