import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import express from "express";
import { once } from "node:events";
import { createOvernightAgent, mountOvernightAgent } from "../dist/modules/overnight/agent.js";
import { handleHttpError } from "../dist/http/errors.js";
import { dbOptions, jobFixture } from "./fixtures/job-search.mjs";

const evidence = ["My CV lists React"];

test("overnight run persists matches, fences stopped inference, and needs fresh AI consent after restart", dbOptions, async t => {
  const {pool,admin,owner,rule,cv} = await jobFixture(t);
  const {rows:[source]} = await admin.query(`insert into app.discovery_sources(user_id,module,adapter_id,platform,method,name,scope,
    simulated,catalog_revision,reviewed_at,enabled,interval_minutes)
    values($1,'jobs','linkedin_web_ph','linkedin','browser','LinkedIn fixture','PH',false,repeat('c',64),now(),true,60) returning id`,[owner]);
  const {rows:[projectSource]} = await admin.query(`insert into app.discovery_sources(user_id,module,adapter_id,platform,method,name,scope,
    simulated,catalog_revision,reviewed_at,enabled,interval_minutes)
    values($1,'freelancer','freelancer_web','freelancer','browser','Freelancer fixture','https://www.freelancer.com/jobs/web-development/',false,repeat('c',64),now(),true,60) returning id`,[owner]);
  const {rows:[alertSource]} = await admin.query(`insert into app.discovery_sources(user_id,module,adapter_id,platform,method,name,scope,
    simulated,catalog_revision,reviewed_at,enabled)
    values($1,'jobs','linkedin_mail_ph','linkedin','alert','LinkedIn alert fixture','PH',false,repeat('c',64),now(),true) returning id`,[owner]);
  await admin.query(`with role as (
    insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
    values ($1,'example','developer','Example','Web Developer',now(),now()) returning id)
    insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,listing_url,company,title,
    description,work_mode,location,content_sha256,instructions,first_seen_at,last_seen_at,availability)
    select $1,role.id,'linkedin','linkedin_web_ph','123','https://www.linkedin.com/jobs/view/123','Example',
    'Web Developer','Part-time. Required skills: React','remote','Philippines',decode(repeat('ac',32),'hex'),'{}',now(),now(),'open' from role`,[owner]);
  await admin.query(`update app.discovery_job_matches set score=100,status='qualified',reason='meets_criteria',
    cv_version_id=$2,rule_id=$3,rule_version=1,notice_at=now(),rules_digest=md5($3::uuid::text||':1'),
    evidence='{"policy_version":"ph-remote-part-time-web-v1","matched_skills":["React"]}' where user_id=$1`,[owner,cv,rule]);
  const {rows:[project]} = await admin.query(`insert into app.leads(user_id,module,identity_key,title,excerpt,contact_instruction,
    decision,availability,preference_version,content_digest,purge_at) values($1,'freelancer',repeat('a',64),'Store redesign',
      'We need React for a store redesign.', 'proposal','matched','open',1,repeat('b',64),now()+interval '1 day') returning id`,[owner]);
  await admin.query(`insert into app.lead_origins(user_id,module,lead_id,source_id,external_key,link,link_digest,content_digest,observed_at)
    values($1,'freelancer',$2,$3,repeat('a',64),'https://www.freelancer.com/projects/web-design/store-redesign',
      repeat('a',64),repeat('b',64),now())`,[owner,project.id,projectSource.id]);
  const {rows:[pending]} = await admin.query(`insert into app.leads(user_id,module,identity_key,title,excerpt,contact_instruction,
    decision,availability,preference_version,content_digest,purge_at) values($1,'freelancer',repeat('c',64),'Booking website',
      'We need React for a booking website.', 'proposal','matched','unknown',1,repeat('d',64),now()+interval '1 day') returning id`,[owner]);
  await admin.query(`insert into app.lead_origins(user_id,module,lead_id,source_id,external_key,link,link_digest,content_digest,observed_at)
    values($1,'freelancer',$2,$3,repeat('c',64),'https://www.freelancer.com/projects/web-design/booking-website',
      repeat('c',64),repeat('d',64),now())`,[owner,pending.id,projectSource.id]);

  let calls = 0, decide, inFlight;
  const provider = { connected:()=>true, generate:async (_owner,_instructions,input,_mode,signal) => {
    calls++;
    if (inFlight) { inFlight(signal); return await new Promise(resolve => { decide = resolve; }); }
    if (input.roles) return '{"roles":[0]}';
    if (input.approved_skills) return JSON.stringify({fit:"strong",need:"Store redesign",rationale:"React is listed",gap:"Clarify scope",
      evidence:"We need React",skills:["React"],approach:"Start with the current store layout.",question:"Which pages need updating?"});
    return '{"recommendation":"recommend","matches":[0],"concerns":[]}';
  }};
  const start = {cv,rule,version:1,platforms:["linkedin","freelancer"],sharing:true,prepare:true,evidence};
  const first = createOvernightAgent(pool,owner,provider,false,true);
  const second = createOvernightAgent(pool,owner,provider,false,true);
  t.after(() => { first.stop(); second.stop(); });
  await assert.rejects(first.start({...start,sending:true}),{code:"overnight_invalid"});
  await assert.rejects(first.start({...start,evidence:["Fabricated evidence"]}),{code:"overnight_inputs_changed"});
  const {id} = await first.start(start);
  await assert.rejects(first.start(start),{code:"overnight_active"});
  await admin.query(`insert into app.job_alert_previews(user_id,source_id,item_key,title,employer,link,received_at,purge_at)
    values($1,$2,repeat('e',64),'React contract','Example','https://www.linkedin.com/jobs/view/124',now(),now()+interval '1 day'),
          ($1,$2,repeat('f',64),'Web Developer','Example','https://www.linkedin.com/jobs/view/123',now(),now()+interval '1 day')`,
  [owner,alertSource.id]);
  await first.tick();
  const status = await first.status();
  assert.equal(status.cycles[0].state,"complete");
  assert.equal(status.cycles[0].added,3);
  assert.equal(status.report.items.length,4);
  assert.equal(status.report.items.filter(item=>item.prepared).length,2);
  assert.equal(status.report.items.find(item=>item.id===pending.id).verified_at,null);
  assert.equal(status.report.items.find(item=>item.url.endsWith("/124")).verified_at,null);
  assert.equal(status.report.submissions,0);
  assert.equal(calls,3);
  assert.doesNotMatch(JSON.stringify((await admin.query("select settings from app.overnight_runs")).rows),/My CV lists|React/);
  first.stop();
  await admin.query("update app.overnight_runs set due_at=clock_timestamp()-interval '125 minutes' where id=$1",[id]);
  await second.tick();
  const afterRestart = await second.status();
  assert.equal(afterRestart.run.ai,"confirmation_required");
  assert.equal(afterRestart.cycles.length,2);
  assert.equal(afterRestart.cycles[1].missed,2);
  assert.equal(afterRestart.cycles[1].added,0);
  assert.equal(calls,3);
  await assert.rejects(second.authorize(id,{generation:1,sharing:true,evidence:["Different evidence"]}),{code:"overnight_changed"});
  await second.authorize(id,{generation:1,sharing:true,evidence});
  await admin.query("update app.overnight_runs set due_at=clock_timestamp() where id=$1",[id]);
  const pendingRequest = new Promise(resolve => {inFlight=resolve;});
  const tick = second.tick();
  const signal = await Promise.race([pendingRequest,tick.then(()=>assert.fail("The AI request should still be running"))]);
  await second.command(id,{generation:2,action:"stop"});
  assert.equal(signal.aborted,true);
  decide('{"roles":[0]}');
  await tick;
  const afterStop = await second.status();
  assert.equal(afterStop.run.state,"stopped");
  assert.equal(afterStop.cycles.at(-1).state,"interrupted");
  assert.equal(afterStop.report.items.filter(item=>item.prepared).length,2);
  await admin.query(`update app.discovery_sources set suspended_reason='provider_authorization_required' where id=$1`,[source.id]);
  assert.equal((await second.status()).report.items.some(item=>item.platform==="linkedin" && item.verified_at),false);
  const restored = createOvernightAgent(pool,owner,provider,true,true);
  assert.deepEqual((await restored.status(id)).report.items,[]);
  await admin.query(`insert into app.discovery_runs(user_id,source_id,source_revision,run_key,status,started_at,finished_at)
    values($1,$2,1,'overnight-fixture-later-scan','completed',now(),now())`,[owner,projectSource.id]);
  assert.equal((await second.status()).report.items.find(item=>item.id===project.id).verified_at,null);
  const wrong = createOvernightAgent(pool,randomUUID(),undefined,false,false);
  await assert.rejects(wrong.status(id),{code:"overnight_missing"});
  for (const table of ["applications","drafts","dispatches","jobs"]) {
    assert.equal((await admin.query(`select * from app.${table}`)).rowCount,0,table);
  }
  assert.equal((await admin.query(`select state from app.leads where id=$1`,[project.id])).rows[0].state,"new");

  const reportApp = express();
  reportApp.use(express.json());
  mountOvernightAgent(reportApp,second);
  reportApp.use(handleHttpError);
  const listener = reportApp.listen(0,"127.0.0.1");
  await once(listener,"listening");
  t.after(()=>new Promise(resolve=>listener.close(resolve)));
  const base = `http://127.0.0.1:${listener.address().port}/overnight`;
  const request = await fetch(base,{method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({cv,rule,version:1,platforms:["freelancer"]})});
  assert.equal(request.status,201);
  const next = await request.json();
  for (let interval=0; interval<8; interval++) {
    await admin.query("update app.overnight_runs set due_at=clock_timestamp() where id=$1",[next.id]);
    await second.tick();
  }
  await admin.query(`update app.overnight_runs set started_at=clock_timestamp()-interval '8 hours',
    ends_at=clock_timestamp()-interval '1 second' where id=$1`,[next.id]);
  await second.tick();
  const result = await fetch(base+"?run="+next.id);
  assert.equal(result.status,200);
  const journal = await result.json();
  assert.equal(journal.run.state,"complete");
  assert.equal(journal.cycles.length,8);
  assert.equal(journal.cycles.reduce((sum,cycle)=>sum+cycle.added,0),2);
  assert.equal(journal.report.submissions,0);
});
