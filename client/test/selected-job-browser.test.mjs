import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { selectedTab, workspaceTab } from "../../extensions/job-assistant/tab.mjs";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("selected posting needs consent, matching evidence, matching job ID and separate letter release", browserOptions, async t => {
  const cv = randomUUID();
  const writes = [];
  const { page } = await startBrowserFixture(t, ({ path, request, reply }) => {
    if (request.method() !== "GET") writes.push([path,request.postDataJSON()]);
    if (path === "/profile") return reply({ user_id: "local" });
    if (path === "/chatgpt/connection") return reply({ connected: true });
    if (path === "/discovery/job-alerts") return reply({ configured: false });
    if (path === "/job-ai/options") return reply({ rules: [], cv, evidence: ["My CV lists React"] });
    if (path === "/job-ai/recent") return reply({ items: [] });
    if (path === "/job-ai") return reply({ state: "ready", results: { hits: [], checked: null } });
    if (path === "/job-ai/selected") return reply({ findings: { summary: "React matches.", gaps: "Check hours.", fit: "recommend" },
      letter: "Dear hiring team,\n\nMy CV lists React." });
    return reply({},404);
  }, undefined, { local: true });
  await page.goto("/job-search");
  await page.locator("#selected-job-assistant").waitFor();
  const exchange = (action,payload) => page.evaluate(({action,payload}) => window.workspaceTab(action,payload),{action,payload});
  await page.evaluate("window.workspaceTab = " + workspaceTab.toString());
  const job = { board:"linkedin", url:"https://www.linkedin.com/jobs/view/42", title:"Web Developer", company:"Studio",
    location:"Manila", description:"Part-time web development. Required skills: React." };
  assert.equal((await exchange("link")).ready,true);
  assert.equal((await exchange("send",{ ...job,url:"https://other.example.test/" })).accepted,false);
  assert.equal((await exchange("send",job)).accepted,true);
  await page.getByLabel("Public posting").waitFor();
  assert.equal((await exchange("send",job)).accepted,false);
  await page.getByLabel("My CV lists React").check();
  await page.getByRole("button",{ name:"Analyze selected job" }).click();
  assert.deepEqual(writes,[]);
  await page.getByLabel(/Share public job details/).check();
  await page.getByRole("button",{ name:"Analyze selected job" }).click();
  await page.getByText("React matches.",{ exact:true }).waitFor();
  assert.deepEqual(writes,[["/job-ai/selected",{ ...job, cv, consent:true, evidence:["My CV lists React"] }]]);
  assert.equal((await exchange("load",job.url)).letter,null);
  await page.getByLabel(/Allow the linked extension/).check();
  assert.equal((await exchange("load",job.url+"1")).letter,null);
  assert.match((await exchange("load",job.url)).letter,/React/);
  await page.getByRole("button",{ name:"Clear selected posting" }).click();
  assert.equal((await exchange("load",job.url)).letter,null);
});

test("both Chrome job adapters read visible descriptions and only fill a single explicit non-autosaving control", browserOptions, async t => {
  const { page } = await startBrowserFixture(t, ({reply}) => reply({},404), undefined, {local:true});
  const letter = "Dear hiring team,\nReact is on my CV.";
  const linkedin = "https://www.linkedin.com/jobs/view/123";
  const jobstreet = "https://ph.jobstreet.com/job/345";
  const form = '<form data-autosave="off"><label for="letter">Cover letter</label><textarea id="letter"></textarea></form>';
  const posting = '<h1 class="top-card-layout__title" data-automation="job-detail-title">Web Developer</h1>' +
    '<div class="topcard__org-name-link" data-automation="advertiser-name">Studio</div>' +
    '<div class="show-more-less-html__markup" data-automation="jobAdDetails">Part-time web developer. React required. team@example.test</div>';
  await page.route(/^https:/,route => route.fulfill({contentType:"text/html",body:posting+form}));
  for (const url of [linkedin,jobstreet]) {
    await page.goto(url+"?ref=tracking");
    await page.evaluate("window.selectedTab = " + selectedTab.toString());
    const action = (name, expected = url) => page.evaluate(({name,expected,letter}) =>
      window.selectedTab(name,expected,letter),{name,expected,letter});
    const {job,error} = await action("read"); assert.ok(job,url+" "+error+" "+page.url());
    assert.equal(job.url,url);
    assert.doesNotMatch(job.description,/@/);
    await page.evaluate(() => {
      document.head.insertAdjacentHTML("beforeend", '<link rel="canonical" href="/job/999">');
    });
    assert.ok((await action("read")).error);
    assert.ok((await action("fill")).error);
    await page.evaluate(() => document.querySelector('link[rel="canonical"]').remove());
    assert.ok((await action("fill",url+"1")).error);
    assert.equal(await page.locator("textarea").inputValue(),"");
    assert.equal((await action("fill")).filled,true);
    assert.equal(await page.locator("textarea").inputValue(),letter);
    assert.ok((await action("fill")).error);
    for (const changed of [form.replace("off","on"),form.replace('Cover letter','Salary'),
      ...['<input type="file">','<input type="checkbox">','<input type="password">','<button>Submit</button>'].map(
        field=>form.replace("</form>",field+"</form>"))]) {
      await page.evaluate(html => { document.body.innerHTML=html; },posting+changed);
      assert.ok((await action("fill")).error);
      assert.equal(await page.locator("textarea").inputValue(),"");
    }
    await page.evaluate(() => {document.title="Security check";});
    assert.ok((await action("read")).error);
  }
});
