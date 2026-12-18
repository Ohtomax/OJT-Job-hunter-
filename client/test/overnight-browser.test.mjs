import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("overnight setup uses scoped local discovery and reports zero submissions after a pause", browserOptions, async context => {
  const id = randomUUID(), cv = randomUUID(), rule = randomUUID();
  let started, command, run;
  const date = new Date().toISOString();
  const {page} = await startBrowserFixture(context, ({request,path,reply}) => {
    if (path === "/job-ai/options") return reply({cv,rules:[{id:rule,version:1,name:"Part-time Web",min_match_score:70}],
      evidence:["My CV lists React"],paused:false,live:false});
    if (path === "/overnight" && request.method() === "POST") {
      started = request.postDataJSON();
      run = {id,state:"running",generation:1,starts:date,ends:date,platforms:started.platforms,planned:0,analyzed:0,ai:"off"};
      return reply({id},201);
    }
    if (path === "/overnight/"+id && request.method() === "PATCH") {
      command = request.postDataJSON();
      run = {...run,state:"paused",generation:2};
      return reply({},200);
    }
    if (path === "/overnight") return reply({ready:true,connected:false,run,history:run ? [run] : [],cycles:[],
      sources:[{id:randomUUID(),platform:"jobstreet",name:"JobStreet direct",method:"browser",health:"blocked",coverage:"unverified",
        reason:"provider_authorization_required",available:false},
      {id:randomUUID(),platform:"freelancer",name:"Freelancer projects",method:"browser",health:"ready",coverage:"unverified",available:true}],
      report:run && {items:[{id:randomUUID(),title:"Store redesign",platform:"freelancer",url:"https://www.freelancer.com/projects/web-design/store-redesign",score:null,
        verified_at:null,prepared:false}],activity:[],submissions:0}});
    if (path === "/profile") return reply({user_id:"local",time_zone:"Asia/Manila"});
    return reply({},404);
  },undefined,{local:true});
  await page.goto("/job-search?mode=overnight");
  await page.getByRole("heading",{name:"Overnight Agent",exact:true}).waitFor();
  await page.getByText("JobStreet direct",{exact:true}).waitFor();
  assert.equal(await page.getByLabel("Duration in hours").inputValue(),"8");
  await page.getByRole("button",{name:"Start Overnight Agent"}).click();
  await page.getByRole("button",{name:"Pause run"}).click();
  await page.getByRole("button",{name:"Resume run"}).waitFor();
  await page.getByText("0 submissions").waitFor();
  await page.getByText("Availability unverified",{exact:false}).waitFor();
  assert.deepEqual(started,{cv,rule,version:1,hours:8,interval:60,minimum:70,
    platforms:["linkedin","jobstreet","freelancer"],sharing:false,prepare:false});
  assert.deepEqual(command,{generation:1,action:"pause"});
});
