import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";
import { workspaceTab } from "../../extensions/job-assistant/tab.mjs";

test("current AI recommendation supports explicit local preparation and no application writes", browserOptions, async t => {
  const cv = randomUUID(), rule = randomUUID(), id = randomUUID();
  const url = "https://www.linkedin.com/jobs/view/42";
  const item = {id,revision:"a".repeat(64),url,company:"Acme",title:"Web Developer",score:85,
    valid_until:new Date(Date.now()+120000).toISOString(),letter:"Dear hiring team,\n\nI built a React project."};
  const writes = [];
  let running = false;
  let current = item;
  const { page } = await startBrowserFixture(t, ({request,path,reply}) => {
    if (request.method() !== "GET") writes.push([path,request.postDataJSON()]);
    if (path === "/chatgpt/connection") return reply({ connected:true, enabled:true });
    if (path === "/job-ai") return reply({ state:"ready",results:{ hits:[] } });
    if (path === "/job-ai/options") return reply({cv,evidence:["My CV lists React"],
      rules:[{id:rule,version:1,name:"Part-time",min_match_score:70}],paused:false,live:false});
    if (path === "/job-ai/recent") return reply({items:[]});
    if (path === "/discovery/job-alerts") return reply({configured:false,active:[]});
    if (path === "/discovery/job-letters") return reply({items:[item]});
    if (path === "/discovery/job-letters/"+id) return reply(current);
    if (path === "/discovery/job-analysis") {
      if (request.method()==="POST") running=true;
      return reply({state:running?"running":"ready",hours:0,history:[],leads:[],prepare_letters:running});
    }
    return reply({},404);
  },undefined,{local:true});
  await page.goto("/job-search");
  await page.getByRole("button",{name:"Select listed skills"}).click();
  await page.getByLabel(/Prepare cover letters locally/).check();
  await page.getByLabel(/Share these excerpts/).check();
  await page.getByRole("button",{name:"Start discovery agent"}).click();
  await page.getByText(/Preparing letters for verified/).waitFor();
  assert.equal(await page.getByLabel("Prepared cover letter").inputValue(),item.letter);
  assert.equal(await page.getByRole("link",{name:"Open original job"}).getAttribute("href"),url);
  await page.evaluate("window.workspaceTab = "+workspaceTab.toString());
  const load = (link=url)=>page.evaluate(value=>window.workspaceTab("load",value),link);
  const release = page.getByLabel(/Allow the linked Chrome extension/);
  assert.equal((await load()).letter,null);
  await release.check();
  assert.equal((await load(url+"7")).letter,null);
  assert.equal((await load()).letter,item.letter);
  await release.uncheck();
  assert.equal((await load()).letter,null);
  await release.check();
  current = {...item,revision:"b".repeat(64)};
  assert.equal((await load()).letter,null);
  current = {...item,valid_until:new Date(0).toISOString()};
  assert.equal((await load()).letter,null);
  await page.setViewportSize({width:375,height:812});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  assert.equal(writes.length,1);
  assert.equal(writes[0][0],"/discovery/job-analysis");
  assert.equal(writes[0][1].prepare_letters,true);
  assert.equal(writes[0][1].sending,undefined);
});

test("discovery requires evidence and distinct sharing consent, shows blocked channels, and never invokes drafting", browserOptions, async t => {
  const cv = randomUUID(), rule = randomUUID();
  const at = new Date().toISOString();
  const writes = [];
  let state = "ready";
  const { page } = await startBrowserFixture(t, ({request,path,reply}) => {
    if (request.method() !== "GET") writes.push([request.method(),path,request.postDataJSON()]);
    if (path === "/chatgpt/connection") return reply({ connected:true, enabled:true });
    if (path === "/job-ai") return reply({ state:"ready",results:{ hits:[] } });
    if (path === "/job-ai/options") return reply({ cv, evidence:["My CV lists React","Built a small project."],
      rules:[{id:rule,version:2,name:"Part-time",min_match_score:70}], paused:false, live:false });
    if (path === "/job-ai/recent") return reply({items:[]});
    if (path === "/discovery/job-letters") return reply({items:[]});
    if (path === "/discovery/job-alerts") return reply({ configured:true,active:["linkedin_mail_ph"],
      rules:[{id:"linkedin_mail_ph",name:"LinkedIn",sender:"jobalerts-noreply@linkedin.com"}],sources:[
      { id:"one",name:"LinkedIn PH",version:2,method:"browser",operating_state:"blocked",enabled:true,
        reason:"browser_layout_unavailable",coverage:"unverified",discovered_count:0,qualified_count:0,incomplete_count:0,rejected_count:0 },
    ]});
    if (path === "/discovery/job-analysis") {
      if (request.method()==="POST") state="running";
      if (request.method()==="DELETE") state="stopped";
      return reply({ state,hours:state==="ready" ? 0 : 8,planned:2,searched:2,analyzed:0,limit:10,
        next:state==="running" ? at:null, until:state==="running" ? at:null,
        history:state==="ready" ? [] : [
          {at:new Date(Date.parse(at)-3600000).toISOString(),titles:["React Developer"],found:0,added:0,employers:0,issue:"missing_citations"},
          {at,titles:["Web Developer"],found:0,added:0,employers:0,issue:"empty_search_text"}],
        leads:state==="ready" ? [] : [{url:"https://jobs.lever.co/company/11111111-1111-4111-a111-111111111111",
          title:"Part-time React role",last_seen_at:at}] });
    }
    return reply({},404);
  },undefined,{local:true});
  await page.goto("/job-search");
  const start = page.getByRole("button",{name:"Start discovery agent"});
  await start.waitFor();
  await page.getByText("Blocked",{exact:true}).waitFor();
  await page.getByText(/Gmail alerts via Apple Mail/).click();
  await page.getByText("linkedin_mail_ph.scpt").waitFor();
  await page.getByText("jobalerts-noreply@linkedin.com").waitFor();
  assert.equal(await start.isEnabled(),false);
  assert.equal(await page.getByLabel(/Prepare cover letters locally/).isChecked(),false);
  await page.getByRole("button",{name:"Select listed skills"}).click();
  await start.click();
  assert.equal(writes.length,0);
  await page.getByLabel(/Share these excerpts/).check();
  await start.click();
  await page.getByRole("link",{name:"Part-time React role"}).waitFor();
  await page.getByText(/No usable employer links returned.*Board assessments can continue/).waitFor();
  await page.getByText(/ChatGPT returned no search text.*Board assessments can continue/).waitFor();
  await page.getByText(/Next search ·/).waitFor();
  assert.deepEqual(writes,[["POST","/discovery/job-analysis",{cv,rule,version:2,hours:8,analyses:10,
    web:true,include_targets:false,evidence:["My CV lists React"],sharing:true}]]);
  assert.ok(await page.getByRole("button",{name:"Search and draft"}).isDisabled());
  await page.setViewportSize({width:375,height:812});
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
  await page.getByRole("button",{name:"Stop agent"}).click();
  await start.waitFor();
  assert.deepEqual(writes[1].slice(0,2),["DELETE","/discovery/job-analysis"]);
  assert.equal(writes.length,2);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=window.innerWidth));
});
