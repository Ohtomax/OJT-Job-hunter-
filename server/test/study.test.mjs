import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import pg from "pg";
import express from "express";
import { handleHttpError } from "../dist/http/errors.js";
import { mountStudy } from "../dist/modules/study/router.js";
import { readMaterial, studyRequest, grade } from "../dist/modules/study/material.js";

const settings = { topic: "React hooks", difficulty: "Intermediate", language: "English",
  notes: true, examples: true, count: 5, explanations: true };
const content = {
  sections: [{ heading: "State", text: "State can change over time.", example: "const [n, setN] = useState(0);" }],
  questions: Array.from({length: 5}, (_, i) => ({ concept: "Concept " + i, prompt: "Question " + i,
    choices: i === 0 ? ["True","False"] : ["A","B","C","D"], answer: i % 2, explanation: "Reason " + i })),
};
const parse = (overrides = {}, options = {}) => readMaterial(JSON.stringify({...content,...overrides}), {...settings,...options});

test("study requires consent, bounded topic, valid settings and no unrelated input", () => {
  const valid = { ...settings, consent: true };
  assert.deepEqual(studyRequest.parse(valid),valid);
  for (const invalid of [{topic:" "},{topic:"a".repeat(201)},{count:6},{consent:false},{cv:"private"},
    {notes:false},{notes:false,examples:false,count:0,explanations:false}]) {
    assert.equal(studyRequest.safeParse({...valid,...invalid}).success,false);
  }
});

test("study parses fenced lessons, rejects malformed or ambiguous quizzes and allows notes alone", () => {
  assert.deepEqual(readMaterial("```json\n"+JSON.stringify(content)+"\n```",settings),content);
  assert.deepEqual(parse({questions:[]},{count:0,explanations:false}).questions,[]);
  assert.deepEqual(parse({sections:[]},{notes:false,examples:false}).sections,[]);
  for (const bad of [{questions: []},{sections: []},{sections:[{...content.sections[0],example:""}]},
    ...[{answer:2},{choices:["X","Y"]},{choices:["True","true"]},{prompt:"Question 1"},
      {explanation:""}].map(change=>({questions:[{...content.questions[0],...change},...content.questions.slice(1)]}))]) {
    assert.throws(()=>parse(bad),{code:"invalid_study_material"});
  }
  assert.throws(()=>readMaterial("invalid",settings),{code:"invalid_study_material"});
});

test("grade validates all answers, respects original indices and reports missed concepts", () => {
  assert.throws(()=>grade(content.questions,[0],[2]),{status:422});
  assert.throws(()=>grade(content.questions,[0,1],[0]),{status:422});
  assert.deepEqual(grade(content.questions,[1,4],[0,0]),{correct:1, missed:[1]});
});

test("local study API saves validated lessons, isolates owners and grades full and missed attempts once",
  {skip: !process.env.OJT_STUDY_FIXTURE_DB || !process.env.OJT_FIXTURE_PG_PORT}, async t => {
  const config = {host: "127.0.0.1", port:Number(process.env.OJT_FIXTURE_PG_PORT), database:process.env.OJT_STUDY_FIXTURE_DB};
  const db = new pg.Pool({...config,user:"ojt_fixture"});
  const pool = new pg.Pool({...config,user:"ojt_api_fixture"});
  t.after(()=>Promise.all([db.end(),pool.end()]));
  const owner = (await db.query("select workspace_id from app.local_workspace")).rows[0]?.workspace_id ?? randomUUID();
  await db.query("insert into app.profiles(user_id,full_name) values($1,'Learner') on conflict do nothing",[owner]);
  await db.query("insert into app.local_workspace(workspace_id) values($1) on conflict do nothing",[owner]);
  let subject = owner, connected = true, raw = "malformed", calls = 0;
  const api = express();
  api.use(express.json(),(_req,res,next)=>{res.locals.candidate={userId:subject};next();});
  mountStudy(api,pool,{connected:()=>connected,generate:async (id,_,input)=>{
    assert.equal(id,owner);assert.deepEqual(input,settings);calls++;return raw;
  }});
  api.use(handleHttpError);
  const server = api.listen(0,"127.0.0.1");
  await once(server,"listening");
  t.after(()=>server.close());
  async function request(suffix,body,status=200) {
    const res = await fetch("http://127.0.0.1:"+server.address().port+"/study"+suffix,
      body && {method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
    const value = await res.json();
    assert.equal(res.status,status,JSON.stringify(value));return value;
  }
  const input = {...settings,consent:true};
  const before = (await request("")).items.length;
  await request("",settings,422);
  await request("",input,502);
  assert.equal((await request("")).items.length,before);
  raw=JSON.stringify(content);
  const {id} = await request("",input,201);
  const path="/"+id;
  connected=false;
  await request("",input,409);
  const lesson=await request(path);
  assert.equal(lesson.questions.length,5);
  assert.equal(lesson.questions[0].answer,undefined);
  assert.equal(lesson.questions[0].explanation,undefined);
  assert.equal(lesson.latest,null);
  const attempt = {id:randomUUID(),answers:[1,1,0,1,0]};
  await request(path+"/attempts",{...attempt,answers:[0]},422);
  await request(path+"/attempts",{...attempt,practiceFrom:randomUUID()},404);
  const [first,repeat] = await Promise.all([1,2].map(()=>request(path+"/attempts",attempt)));
  assert.deepEqual(first,repeat);
  assert.equal(first.correct,4);
  assert.deepEqual(first.missed,[0]);
  assert.equal(first.review[0].explanation,"Reason 0");
  await request(path+"/attempts",{...attempt,answers:[0,1,0,1,0]},409);
  const practice=await request(path+"/attempts",{id:randomUUID(),practiceFrom:first.id,answers:[0]});
  assert.equal(practice.correct,1);
  assert.deepEqual(practice.missed,[]);
  assert.equal((await request(path)).history.length,2);
  const row=(await request("")).items.find(item=>item.id===id);
  assert.equal(row.attempts,2);
  assert.equal(row.fullScore,80);
  subject=randomUUID();
  assert.equal((await request("")).items.length,0);
  await request(path,undefined,404);
  await request(path+"/attempts",attempt,404);
  assert.equal(calls,2);
});
