import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { createCandidateTransaction } from "../../server/dist/integrations/candidate-transaction.js";
import { listSources, sourceProjection } from "../../server/dist/modules/discovery/discovery-repository.js";
import { jobSearchPages } from "@ojt-job-hunter/server/source-catalog";
import { createJobSearchAdapter, jobSearchCatalog } from "../dist/adapters/job-search-pages.js";
import { DiscoveryFeedError } from "../dist/adapters/licensed-json-feed.js";
import { registerSources, syncSourceCatalog } from "../dist/adapters/source-registry.js";
import { createDiscoveryWorker } from "../dist/handlers/discovery-job.js";

const detail = '<div class="show-more-less-html__markup">Part-time. Required skills: React. Remote in the Philippines.</div>';
const index = `<ul class="jobs-search__results-list">${[11,12,13].map(id=>`<li class="base-search-card">
  <a class="base-card__full-link" href="/jobs/view/${id}"></a><h3 class="base-search-card__title">Part-time Web Developer</h3>
  <h4 class="base-search-card__subtitle">Example</h4></li>`).join("")}</ul>`;
const street = `<article data-job-id="21"><a data-automation="jobTitle" href="/job/21">Web Developer</a>
  <a data-automation="jobCompany">Example</a><span data-automation="jobLocation">Philippines (Remote)</span></article>`;
const streetDetail = '<div data-automation="job-detail-work-type">Part time</div><div data-automation="jobAdDetails">Required skills: React.</div>';

test("a throttled board commits its validated subset, guards cooldown across worker restart, and leaves the other board running", {
  skip:process.platform!=="darwin" || !process.env.OJT_THROTTLE_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT,
},async t=> {
  const configuration = { host:"127.0.0.1",port:Number(process.env.OJT_FIXTURE_PG_PORT), database:process.env.OJT_THROTTLE_FIXTURE_DB };
  const admin = new pg.Pool({...configuration,user:"ojt_fixture"});
  const discovery = new pg.Pool({...configuration,user:"ojt_discovery_worker_fixture"});
  const api = new pg.Pool({...configuration,user:"ojt_api_fixture"});
  t.after(()=>Promise.all([admin.end(),discovery.end(),api.end()]));
  const userId = randomUUID();
  await admin.query("insert into app.profiles(user_id) values($1)",[userId]);
  await admin.query("insert into app.local_workspace(workspace_id) values($1)",[userId]);
  await admin.query(`insert into app.rules(user_id,id,name,target_titles,request_digest)
    values($1,$2,'Part-time web',array['Web Developer'],decode(repeat('00',32),'hex'))`,[userId,randomUUID()]);
  const sites = new Map(jobSearchPages.map(s=>[s.platform,s.index]));
  const reads = [];
  let linkedin = "detail_throttle";
  const sources = registerSources(jobSearchCatalog,policy=>createJobSearchAdapter(policy,async (_,url)=> {
    const isIndex = url.href===sites.get(policy.platform);
    if (policy.platform==="jobstreet") return isIndex ? street : streetDetail;
    reads.push(isIndex ? "index" : url.pathname);
    if (isIndex && linkedin!=="index_throttle") return index;
    if (!isIndex && (linkedin==="ok" || url.pathname.endsWith("/11"))) return detail;
    const error = new DiscoveryFeedError("provider_throttled",isIndex ? 60 : 10800);
    error.httpStatus = 429;
    throw error;
  }));
  await syncSourceCatalog(discovery,sources);
  await admin.query("update app.discovery_sources set enabled=true where user_id=$1",[userId]);
  const worker = pool=>createDiscoveryWorker(pool,sources.map(s=>s.adapter),{retryAfter:async()=>0});
  const list = async ()=> (await createCandidateTransaction(api)({userId},db=>listSources(db,{module:"jobs",limit:10})))
    .map(row=>sourceProjection(row,false));
  const find = async platform => (await list()).find(s=>s.platform===platform);
  const interval = async ()=> (await admin.query(`select extract(epoch from (provider_cooldown_until-clock_timestamp()))::int as seconds,
    provider_throttle_streak as streak from app.discovery_sources where adapter_id='linkedin_web_ph' and user_id=$1`,[userId])).rows[0];
  const expireCooldown = ()=>admin.query(`update app.discovery_sources set next_due_at=null,provider_cooldown_until=clock_timestamp()-interval '1 second'
    where user_id=$1 and adapter_id='linkedin_web_ph'`,[userId]);
  const first = worker(discovery);
  assert.equal(await first.schedule(),2);
  assert.equal(await first.runOne(),true);
  assert.equal(await first.runOne(),true);
  assert.deepEqual(reads,["index","/jobs/view/11","/jobs/view/12"]);
  const direct = await find("linkedin");
  assert.equal(direct.reason,"provider_throttled");
  assert.equal(direct.operating_state,"partial");
  assert.equal(direct.last_accepted_count,1);
  assert.equal(direct.discovered_count,1);
  assert.equal(direct.diagnostics.http_status,429);
  const other = await find("jobstreet");
  assert.equal(other.discovered_count,1);
  assert.equal(other.provider_cooldown_until,null);
  const floor = await interval();
  assert.ok(floor.seconds>=10790 && floor.seconds<=10800,JSON.stringify(floor));
  assert.equal(floor.streak,1);
  assert.ok(+direct.next_check_at>=+direct.provider_cooldown_until);
  assert.deepEqual((await admin.query(`select status,accepted_count,finished_at is not null as finished
    from app.discovery_runs where source_id=$1`,[direct.id])).rows,[{status:"partial",accepted_count:1,finished:true}]);
  await admin.query("update app.discovery_sources set interval_minutes=120,next_due_at=null where id=$1",[direct.id]);
  const restartedPool = new pg.Pool({...configuration,user:"ojt_discovery_worker_fixture"});
  t.after(()=>restartedPool.end());
  const restarted = worker(restartedPool);
  assert.equal(await restarted.schedule(),0);
  assert.equal(await restarted.runOne(),false);
  assert.equal(reads.length,3);

  linkedin = "index_throttle";
  await expireCooldown();
  assert.equal(await restarted.schedule(),1);
  assert.equal(await restarted.runOne(),true);
  assert.equal(reads.at(-1),"index");
  const second = await find("linkedin");
  assert.equal(second.operating_state,"backoff");
  assert.equal(second.last_accepted_count,0);
  assert.equal((await interval()).streak,2);
  assert.ok((await interval()).seconds>=7190);
  assert.deepEqual((await admin.query(`select status,reason from app.discovery_runs where source_id=$1
    order by started_at desc limit 1`,[direct.id])).rows,[{status:"failed",reason:"provider_throttled"}]);

  linkedin = "ok";
  await expireCooldown();
  assert.equal(await restarted.schedule(),1);
  assert.equal(await restarted.runOne(),true);
  assert.deepEqual(await interval(),{ seconds:null,streak:0 });
  assert.equal((await find("linkedin")).discovered_count,3);
  await admin.query("update app.discovery_sources set next_due_at=null where id=$1",[direct.id]);
  assert.equal(await restarted.schedule(),1);
  await admin.query(`update app.discovery_sources set provider_cooldown_until=clock_timestamp()+interval '1 hour',
    provider_throttle_streak=1 where id=$1`,[direct.id]);
  const previousReads = reads.length;
  assert.equal(await restarted.runOne(),true);
  assert.equal(reads.length,previousReads);
  assert.equal(await restarted.runOne(),false);
  for (const table of ["applications","drafts","dispatches"]) {
    assert.equal((await admin.query(`select * from app.${table} where user_id=$1`,[userId])).rowCount,0,table);
  }
});
