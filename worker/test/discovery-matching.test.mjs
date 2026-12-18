import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { evaluateDiscoveryJob, isDiscoveryJobTitle } from "@ojt-job-hunter/domain";
import { jobFixture, dbOptions } from "../../server/test/fixtures/job-search.mjs";
import { createQualificationWorker } from "../dist/handlers/qualification-job.js";
import { leaseTransaction } from "../dist/queue/lease-transaction.js";

const rule = { id: "1", version: "1", enabled: true, target_titles: ["Web Developer"], required_keywords: ["part time"],
  excluded_keywords: [], work_modes: ["remote"], locations: ["Angeles City"], min_match_score: 70 };
const cv = { skills: [{ name: "React", reference: "r" }], experience: [], projects: [] };
const source = { title: "Web Developer", location: "Philippines", description: "Contract parttime. Flexible hours.\nRequired skills: React.",
  work_mode: "remote", availability: "open", instructions: {}, is_current: true };
const evaluate = (patch, candidate = cv, rules = [rule]) => evaluateDiscoveryJob(rules, { ...source, ...patch }, candidate, new Date());

test("part-time PH web aliases require role evidence and explicit PH remote eligibility", () => {
  for (const title of ["Web Developer", "Website Developer", "Web Application Engineer", "Full-stack Developer",
    "Frontend Developer", "Front-end Engineer", "Backend Developer", "React Developer", "Next.js Developer",
    "Node.js Engineer", "Laravel Developer", "PHP Developer", "JavaScript Developer", "TypeScript Developer",
    "WordPress Developer", "Shopify Developer", "Software Developer", "Software Engineer"]) {
    assert.equal(isDiscoveryJobTitle(title), true, title);
    assert.equal(evaluate({ title }).status, "qualified", title);
  }
  assert.equal(isDiscoveryJobTitle("Software Engineer", "Build embedded firmware"), false);
  for (const title of ["Data Analyst","React Native Developer","Game Developer","Nurse"]) {
    assert.equal(evaluate({title}).status, "excluded", title);
  }
  for (const location of ["Angeles City, Pampanga", "Philippines", "Clark Freeport Zone", "Central Luzon", "Cebu City"]) {
    const result = evaluate({ location });
    assert.equal(result.status, "qualified", location);
    assert.equal(result.score, 100);
    assert.equal(result.evidence.flexible, true);
  }
  assert.equal(evaluate({ location: "Remote" }).reason, "missing_ph_eligibility");
  assert.equal(evaluate({ location: null, description: "Open to applicants based in the Philippines. " + source.description }).status, "qualified");
  assert.equal(evaluate({ location: null, description: "Open to applicants in the Philippines. " + source.description }).status, "qualified");
  assert.equal(evaluate({ description: "Not open to applicants from the Philippines. " + source.description }).status, "excluded");
  assert.ok(evaluate({ description: "5 years of experience. " + source.description }).evidence.concerns.includes("experience_duration_unverified"));
  assert.equal(evaluate({ work_mode: null }).reason, "missing_work_mode");
  for (const work_mode of ["hybrid","onsite"]) assert.equal(evaluate({work_mode}).status, "excluded");
  assert.equal(evaluate({availability:"unknown"}).status, "provisional");
  assert.equal(evaluate({availability:"closed"}).status, "expired");
  assert.equal(evaluate({expires_at:new Date(0)}).status, "expired");
});

test("flexibility never establishes hours, contradictory schedules and unpaid roles fail closed", () => {
  const withHours = hours => evaluate({ description: hours + ".\nRequired skills: React." });
  for (const hours of ["Part time", "Part-Time contract", "parttime", "Full time or part time", "part-time / full-time"]) {
    assert.equal(withHours(hours).status, "qualified", hours);
  }
  for (const hours of ["Flexible contract", "Part-time then full-time", "Part-time unpaid", "No part time",
    "Full-time only", "Parttime intern", "Part-time OJT", "Part-time internship", "Part time not offered",
    "Part-time. US only", "Part time. Must be based in the United States", "Part time. Excluding Philippines"]) {
    assert.notEqual(withHours(hours).status, "qualified", hours);
  }
});

test("score uses distinct explicit requirements with evidence only, preserves empty and 69/70 boundaries", () => {
  assert.equal(evaluate({},null).reason, "missing_cv");
  assert.equal(evaluate({},null).score, null);
  assert.equal(evaluate({},cv,[]).reason, "missing_rule");
  assert.equal(evaluate({title:"React Developer",description:"Part time."}).score, null);
  assert.equal(evaluate({},cv,[{...rule,excluded_keywords:["react"]}]).status, "excluded");
  const skills = Array.from({length:100},(_,index) => ({name:"Skill"+index,reference:"r"+index}));
  const description = "Part time.\nRequired skills: " + skills.map(item => item.name).join(", ");
  for (const size of [69,70]) {
    const decision = evaluate({description},{...cv,skills:skills.slice(0,size)});
    assert.equal(decision.score,size);
    assert.equal(decision.status,size<70 ? "below_threshold" : "qualified");
  }
  const experience = [{title:"Web",description:"Built with PHP",reference:"p"}];
  const result = evaluate({description:"Part time.\nRequired skills: React, React, PHP, TypeScript."},{...cv,experience});
  assert.equal(result.score,66);
  assert.deepEqual(result.evidence.experience_references,["p"]);
  assert.deepEqual(result.evidence.missing_skills,["TypeScript"]);
});

test("isolated discovery survives mixed Auto-Send, CV and rule revisions, duplicate observations and expiry", dbOptions, async t => {
  const { admin, owner, cv, rule, transaction } = await jobFixture(t);
  const worker = new pg.Pool({host:"127.0.0.1",database:process.env.OJT_JOB_AI_DB,
    port:Number(process.env.OJT_FIXTURE_PG_PORT), user:"ojt_discovery_worker_fixture"});
  t.after(() => worker.end());
  const run = createQualificationWorker(worker);
  const op = randomUUID(), link = "https://ph.jobstreet.com/job/327";
  const source = async (adapter,url=link) => (await admin.query(`insert into app.listing_sources(
      user_id,opportunity_id,platform,adapter_id,external_key,listing_url,company,title,description,
      location,work_mode,instructions,content_sha256,first_seen_at,last_seen_at,availability,application_method,recruiter_email)
    values($1,$2,'jobstreet',$3,$4,$4,'Example','Web Developer',
      E'Part-time remote role. PHP 20,000 - 40,000 per month. 2 years of experience.\\nRequired skills: React.',
      'Philippines','remote','{}',decode(repeat('00',32),'hex'),now(),now(),'open',
      case when $3='licensed' then 'direct_email' end, case when $3='licensed' then 'fixture@example.test' end)
    returning id`,[owner,op,adapter,url])).rows[0].id;
  const schedule = () => worker.query("select app.schedule_discovered_cv_recheck()");
  async function evaluate(id) {
    await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values($1,'evaluate',$2,$3,now(),5)`, [owner,randomUUID(),{opportunity_id:op,source_id:id}]);
    assert.ok(await run());
  }
  const decision = () => transaction(async db => (await db.query(
    "select * from app.discovery_job_decisions where listing_url=$1",[link])).rows[0]);
  await admin.query(`insert into app.discovery_sources(user_id,adapter_id,platform,method,name,scope,module,simulated,
      reviewed_at,enabled,catalog_revision,interval_minutes)
    values($1,'jobstreet_web_ph','jobstreet','browser','Web','PH','jobs',false,now(),true,repeat('0',64),60),
      ($1,'jobstreet_mail_ph','jobstreet','alert','Alert','PH','jobs',false,now(),true,repeat('0',64),null)`,[owner]);
  await admin.query(`insert into app.opportunities(id,user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
    values($1,$2,'example','web developer','Example','Web Developer',now(),now())`,[op,owner]);
  await admin.query(`insert into app.job_alert_previews(user_id,source_id,item_key,employer,title,link,received_at,purge_at)
    select user_id,id,repeat('1',64),'Example','Web Developer',$2,now(),now()+interval '7 days'
    from app.discovery_sources where user_id=$1 and method='alert'`,[owner,link]);
  const alert = await source("jobstreet_mail_ph");
  await evaluate(alert);
  const provisional = await decision();
  assert.equal(provisional.effective_status,"provisional");
  assert.equal(provisional.notice_at,null);
  const web = await source("jobstreet_web_ph");
  const unrelated = await source("licensed","https://example.test/other");
  await evaluate(unrelated);
  assert.equal((await decision()).notice_at,null);
  await evaluate(web);
  const result = await decision();
  assert.equal(result.id,provisional.id);
  assert.equal(result.eligible,true);
  assert.ok(result.notice_at);
  assert.equal(result.cv_version_id,cv);
  assert.equal(result.listing_id,web);
  // Simulate a pre-upgrade worker selecting an unrelated direct email on this same opportunity.
  await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
    values($1,'evaluate',$2,$3,now(),5)`,[owner,randomUUID(),{opportunity_id:op,source_id:web}]);
  const [lease] = (await worker.query("select * from app.claim_job('evaluate',90)")).rows;
  const leased = leaseTransaction(worker,lease);
  await assert.rejects(leased(db => db.query("select evidence from app.discovery_job_matches")), { code:"42501" });
  await assert.rejects(leased(db => db.query(
    "select app.record_qualification(1,$1,$2,$3,'{}',100::smallint,'legacy')",
    [cv,{id:rule,version:1},{id:unrelated,version:1}])), {code:"42501", message:/row-level security/});
  await leased(db => db.query("select app.finish_job($1,$2,null,null)",[lease.job_id,lease.lease_token]));
  assert.deepEqual((await admin.query("select employment_type,salary,experience from app.listing_sources where id=$1",[web])).rows,
    [{employment_type:"part_time",salary:"PHP 20,000 - 40,000 per month",experience:"2 years of experience"}]);
  await transaction(db => db.query("update app.discovery_job_matches set read_at=now() where id=$1",[result.id]));
  await assert.rejects(transaction(db => db.query("update app.discovery_job_matches set score=0")), { code:"42501" });
  await transaction(async db => {
    await db.query("select set_config('app.user_id',$1,true)",[randomUUID()]);
    assert.equal((await db.query("select * from app.discovery_job_decisions")).rowCount,0);
  });
  await Promise.all([web,alert].map(id => admin.query("update app.listing_sources set last_seen_at=now() where id=$1",[id])));
  await evaluate(web);
  const repeated = await decision();
  assert.equal(repeated.duplicate_count,2);
  assert.ok(repeated.read_at);
  assert.deepEqual(repeated.notice_at,result.notice_at);
  assert.equal(repeated.digest,result.digest);
  await admin.query("update app.rules set excluded_keywords=array['React'] where id=$1",[rule]);
  assert.equal((await decision()).effective_reason,"rule_changed");
  await schedule();
  assert.ok(await run());
  assert.equal((await decision()).effective_status,"excluded");
  await admin.query("update app.profiles set active_cv_version_id=null where user_id=$1",[owner]);
  await admin.query("update app.rules set excluded_keywords='{}' where id=$1",[rule]);
  await schedule();
  assert.ok(await run());
  assert.equal((await decision()).effective_reason,"missing_cv");
  await admin.query("update app.profiles set active_cv_version_id=$1 where user_id=$2",[cv,owner]);
  assert.ok(await run());
  assert.equal((await decision()).eligible,true);
  await evaluate(await source("jobstreet_web_ph","https://ph.jobstreet.com/job/328"));
  assert.equal((await admin.query("select id from app.discovery_job_matches")).rowCount,2);
  await admin.query("update app.listing_sources set expires_at=now() where id=$1",[web]);
  assert.equal((await decision()).effective_status,"expired");
  for (const table of ["applications","drafts","dispatches"]) assert.equal((await admin.query("select id from app."+table)).rowCount,0);
  assert.equal((await admin.query("select id from app.jobs where kind<>'evaluate'")).rowCount,0);
});
