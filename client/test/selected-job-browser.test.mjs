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
    location:null, description:"Part-time web development. Required skills: React." };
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

test("LinkedIn reads one scoped posting with sticky headings and nested descriptions", browserOptions, async t => {
  const { page } = await startBrowserFixture(t, ({reply}) => reply({},404), undefined, {local:true});
  const url = "https://www.linkedin.com/jobs/view/123";
  const title = '<h1 class="job-details-jobs-unified-top-card__job-title"><a href="/jobs/view/123/">Web Developer</a></h1>';
  const company = '<div class="job-details-jobs-unified-top-card__company-name">Studio</div>';
  const description = "Part-time · Remote\nBuild a React booking site.";
  const sidebar = '<aside data-job-id="999"><h1 class="top-card-layout__title">Recommended job</h1>' +
    '<a class="topcard__org-name-link">Other employer</a><p class="show-more-less-html__markup">Unrelated roles should stay out of this request.</p></aside>';
  await page.route(/^https:/, route => route.fulfill({contentType:"text/html; charset=utf-8",body:
    '<link rel="canonical" href="'+url+'/"><main data-job-id="123">'+title+company+
    '<div class="job-details-jobs-unified-top-card__job-title">Web Developer</div>'+
    '<div id="job-details"><h2>About the job</h2><div class="show-more-less-html__markup">Part-time · Remote<br>Build a React booking site.</div></div>'+
    sidebar+'</main>'}));
  await page.goto(url+"/?ref=sample");
  const read = () => page.evaluate(selectedTab,"read");
  assert.deepEqual((await read()).job,{url,board:"linkedin",title:"Web Developer",company:"Studio",location:null,description});
  await page.locator("main").evaluate(node => node.insertAdjacentHTML("beforeend",
    '<h1 class="top-card-layout__title">Conflicting title</h1>'));
  assert.match((await read()).error,/conflicting.*title/i);
  await page.locator("main > .top-card-layout__title").evaluate(node => node.remove());
  await page.locator("main h1 a").evaluate(node => node.setAttribute("href","/jobs/view/999/"));
  assert.match((await read()).error,/different job/i);
});

test("LinkedIn reads the About the job section in a recognized detail layout", browserOptions, async t => {
  const { page } = await startBrowserFixture(t, ({reply}) => reply({},404), undefined, {local:true});
  const markup = '<main><article data-view-name="job-details" data-job-id="456">' +
    '<div class="job-details-jobs-unified-top-card"><h1>Web Developer</h1><a href="/company/studio/">Studio</a></div>' +
    '<section aria-labelledby="about-job"><h2 id="about-job">About the job</h2>' +
    '<p>Part-time remote role. Build a booking site with React.</p></section></article></main>';
  await page.route(/^https:/, route => route.fulfill({contentType:"text/html",body:markup}));
  await page.goto("https://www.linkedin.com/jobs/view/456/");
  const read = () => page.evaluate(selectedTab,"read");
  assert.equal((await read()).job?.company,"Studio");
  assert.equal((await read()).job?.description,"Part-time remote role. Build a booking site with React.");
  await page.locator("article").evaluate(node => node.removeAttribute("data-view-name"));
  assert.match((await read()).error,/unsupported.*layout/i);
});

test("posting diagnostics distinguish loading, missing fields, long descriptions, conflicts and barriers", browserOptions, async t => {
  const { page } = await startBrowserFixture(t, ({reply}) => reply({},404), undefined, {local:true});
  const title = '<h1 data-automation="job-detail-title">Web Developer</h1>';
  const company = '<p data-automation="advertiser-name">Studio</p>';
  const description = '<div data-automation="jobAdDetails" id="description">Build a React booking site part-time.</div>';
  const posting = title+company+description;
  const url = "https://ph.jobstreet.com/job/789";
  await page.route(/^https:/, route => route.fulfill({contentType:"text/html",body:"<main></main>"}));
  await page.goto(url);
  const checks = [
    ['<main aria-busy="true">'+title+'</main>',/still loading/i],
    ['<main>'+company+description+'</main>',/title.*unavailable/i],
    ['<main>'+title+description+'</main>',/employer.*unavailable/i],
    ['<main>'+title+company+'</main>',/description.*unavailable/i],
    ['<main>'+posting+'<button aria-expanded="false" aria-controls="description">Show more</button></main>',/expand the.*description/i],
    ['<main>'+title+company+'<div data-automation="jobAdDetails">'+'a'.repeat(12001)+'</div></main>',/description.*too long/i],
    ['<main>'+posting+'<p data-automation="jobAdDetails">A different description with unrelated requirements.</p></main>',/conflicting.*description/i],
    ['<main data-job-id="999">'+posting+'</main>',/different job/i],
    ['<main>'+posting+'<div data-automation="expiredJob">Expired</div></main>',/closed/i],
    ['<main>'+posting+'</main><form id="challenge-form">Verify you are human</form>',/security check/i],
  ];
  for (const [html,message] of checks) {
    await page.setContent(html);
    const result = await page.evaluate(selectedTab,"read");
    assert.match(result.error??"",message);
    assert.equal(result.job,undefined);
  }
  await page.setContent("<main>"+posting+"</main>");
  assert.equal((await page.evaluate(selectedTab,"read")).job?.url,url);
  await page.setContent('<main data-automation="job-detail"><header><h1>Web Developer</h1>'+company+
    '</header><section><h2>About the role</h2><p>Build a React booking site part-time.</p></section></main>');
  const {job} = await page.evaluate(selectedTab,"read");
  assert.equal(job?.company,"Studio");
  assert.equal(job?.description,"Build a React booking site part-time.");
  await page.goto("https://ph.jobstreet.com/web-developer-jobs");
  await page.setContent("<main>"+posting+"</main>");
  assert.match((await page.evaluate(selectedTab,"read")).error,/individual.*posting/i);
});
