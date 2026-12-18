import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("job search keeps separate consents, exposes verified evidence and explains partial or failed web searches", browserOptions, async context => {
  const rule = { id: randomUUID(), name: "Web development", mode: "auto_send", version: 1, daily_email_cap: 2, min_match_score: 70 };
  const cv = randomUUID(), id = randomUUID(), preview = randomUUID();
  const targets = [{ id: randomUUID(), platform: "linkedin", employer: "Example", title: "Web Developer" },
    { id: randomUUID(), platform: "jobstreet", employer: "Studio", title: "React Developer" }];
  const recent = { id, company: "Board", title: "React Developer", workflow: "portal_ready", match_score: 80, fit: "recommend" };
  const criteria = { titles: ["Web Developer", "React Developer"], locations: ["Philippines"], requirements: ["React"],
    exclusions: ["Senior"], engagement: "contract", modes: ["remote"] };
  const blank = { checked: null, hits: [], queued: 0, drafted: 0, skipped: 0, partial: false };
  const now = new Date().toISOString();
  const results = { ...blank, checked: now, drafted: 1, skipped: 1, partial: true, hits: [
    { title: "React contracting", url: "https://job-boards.greenhouse.io/board/jobs/123", application: id },
    { title: "Another employer", url: "https://job-boards.greenhouse.io/other/jobs/123" },
  ] };
  let state = "ready", failure, failure_message, failed_operation;
  const writes = [];
  const { page } = await startBrowserFixture(context, ({ request, path, reply }) => {
    if (request.method() !== "GET") writes.push([path, request.method(), request.postDataJSON()]);
    if (path === "/chatgpt/connection") return reply({ connected: true, enabled: true });
    if (path === "/discovery/job-alerts") return reply({ configured: true, active: ["linkedin_mail_ph", "jobstreet_mail_ph"] });
    if (path === "/job-ai/options") return reply({ cv, rules: [rule], live: true, evidence: ["React development", "PHP"] });
    if (path === "/job-ai/preview") return reply({ id: preview, rule, criteria, targets });
    if (path === "/job-ai/recent") return reply({ items: state === "ready" ? [] : [recent] });
    if (path === "/job-ai") {
      if (request.method() === "POST") state = "running";
      if (request.method() === "PATCH") state = request.postDataJSON().paused ? "paused" : "running";
      if (request.method() === "DELETE") state = "stopped";
      return reply({ state, searchLimit: state === "ready" ? 0 : 3, searched: 1, analyzed: 1, limit: 10, failure, failure_message, failed_operation,
        results: state === "ready" ? blank : results });
    }
    if (path === "/profile") return reply({ user_id: "local", time_zone: "Asia/Manila" });
    if (path === "/applications") return reply({ items: [], next_cursor: null });
    if (path === "/applications/" + id) return reply({
      application: { ...recent, role: recent.title, workflow_state: recent.workflow, status: "prospect", platforms: ["greenhouse"] },
      analysis: { fit: "recommend", summary: "Suitable for React work.", gaps: "Project length unclear.",
        matches: [{ requirement: "React required", cv_evidence: "React development" }] },
      draft: { files: [], cover_letter: "Dear hiring team" }, messages: [], next_message_cursor: null, sources: [], action_items: [],
    });
    return reply({}, 404);
  }, undefined, { local: true });
  await page.goto("/job-search");
  await page.getByText("LinkedIn · Enabled").waitFor();
  await page.getByText("JobStreet · Enabled").waitFor();
  const brief = "Remote React contracts";
  await page.getByLabel("Describe the work").fill(brief);
  assert.equal(await page.getByRole("combobox", { name: "Engagement" }).inputValue(), "contract");
  await page.getByRole("button", { name: "Preview search" }).click();
  assert.equal(writes.length, 0);
  await page.getByLabel(/Share this public brief/).check();
  const interrupted = "The ChatGPT response was interrupted. Check your connection and try again.";
  await page.route("**/api/v1/job-ai/preview", route => route.fulfill({
    status: 502, json: { error: { code: "chatgpt_result_invalid", message: interrupted } },
  }), { times: 1 });
  await page.getByRole("button", { name: "Preview search" }).click();
  await page.getByRole("alert").getByText(interrupted).waitFor();
  assert.equal(await page.getByLabel("Describe the work").inputValue(), brief);
  assert.equal(await page.getByRole("button", { name: "Start AI search" }).count(), 0);
  assert.deepEqual(writes, []);
  await page.getByRole("button", { name: "Preview search" }).click();
  await page.getByText(/Web Developer · React Developer/).waitFor();
  assert.equal(await page.getByText(interrupted).count(), 0);
  assert.deepEqual(writes[0], ["/job-ai/preview", "POST", { rule: rule.id, version: 1, cv, brief, engagement: "contract", consent: true }]);
  const start = page.getByRole("button", { name: "Start AI search" });
  assert.equal(await start.isEnabled(), false);
  assert.equal(await page.getByLabel(/Allow automatic email/).isChecked(), false);
  assert.equal(await page.getByLabel(/Example.*LinkedIn/).isChecked(), false);
  await page.getByRole("button", { name: "Select latest 2" }).click();
  await page.getByLabel(/Studio.*JobStreet/).uncheck();
  await page.getByLabel("React development").check();
  await page.getByLabel("Repeat hourly").check();
  await page.getByLabel(/Allow these public/).check();
  const fits = async () => assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await fits();
  await page.setViewportSize({ width: 375, height: 800 });
  await fits();
  await start.click();
  await page.getByText(/Partial coverage/).waitFor();
  assert.deepEqual(writes[1], ["/job-ai", "POST", { preview, hourly: true, searches: 3, analyses: 10, sharing: true, sending: false,
    evidence: [0], targets: [targets[0].id] }]);
  await page.getByText(/Awaiting verification/).waitFor();
  await page.getByText(/80% skill match · Recommended · Portal ready/).waitFor();
  assert.equal(await page.getByRole("link", { name: "Another employer" }).getAttribute("href"), results.hits[1].url);
  await page.getByRole("button", { name: "Pause search" }).click();
  await page.getByRole("button", { name: "Resume search" }).click();
  await page.getByRole("button", { name: "Pause search" }).waitFor();
  await page.getByRole("button", { name: "Stop search" }).click();
  await page.getByText("Stopped", { exact: true }).waitFor();
  await fits();
  await page.getByRole("link", { name: "View verified match" }).click();
  const drawer = page.getByRole("dialog");
  await drawer.getByText("ChatGPT assessment").waitFor();
  await drawer.getByText(/Project length unclear/).waitFor();
  await drawer.getByText("React development").waitFor();
  await drawer.getByText(/Dear hiring team/).waitFor();
  await fits();
  failure = "search_unavailable";
  state = "failed";
  await page.goto("/job-search");
  await page.getByText(/Web search was unavailable/).waitFor();
  await page.getByText(/Last successful search/).waitFor();
  failed_operation = "search";
  failure = "chatgpt_invalid_response";
  failure_message = "ChatGPT returned an empty response. Try again shortly.";
  await page.goto("/job-search");
  await page.getByRole("alert").filter({ hasText: /Web search stopped.*empty response/ }).waitFor();
  failure = "local_database";
  failure_message = undefined;
  failed_operation = "analyze";
  await page.goto("/job-search");
  await page.getByRole("alert").filter({ hasText: /Job analysis stopped.*local database/ }).waitFor();
  await fits();
  assert.equal(writes.length, 5);
});

test("part-time auto-apply exposes blockers, binds the daily cap and allows stopping from the run", browserOptions, async context => {
  const rule = { id: randomUUID(), name: "Part-time Web Developer", version: 1, mode: "auto_send",
    daily_email_cap: 3, min_match_score: 70 };
  const cv = randomUUID(), preview = randomUUID();
  let configured = false, state = "ready", body;
  const { page } = await startBrowserFixture(context, ({ path, request, reply }) => {
    if (path === "/profile") return reply({ user_id: "local" });
    if (path === "/chatgpt/connection") return reply({ connected: true });
    if (path === "/discovery/job-alerts") return reply({ configured: false });
    if (path === "/job-ai/options") return reply({ rules: [rule], cv, evidence: ["My CV lists React"],
      live: configured, licensed: configured });
    if (path === "/job-ai/preview") return reply({ id: preview, rule, criteria: { engagement: "part_time",
      titles: ["Web Developer"], requirements: [], exclusions: [], modes: [], locations: [] } });
    if (path === "/job-ai/recent") return reply({ items: [] });
    if (path === "/job-ai") {
      if (request.method() === "POST") { state = "running"; body = request.postDataJSON(); }
      if (request.method() === "DELETE") state = "stopped";
      return reply({ state, searched: 0, searchLimit: 0, analyzed: 1, limit: 10,
        deliveries: { submitted: 0, pending: 0, held: 0, uncertain: 1 },
        results: { hits: [], drafted: 1, skipped: 1, queued: 1, automatic: body && {
          cap: 2, until: new Date().toISOString(), reasons: { unsupported_portal: 1 },
        } } });
    }
    return reply({},404);
  }, undefined, { local: true });
  async function setup() {
    await page.goto("/job-search");
    await page.getByRole("combobox", { name: "Engagement" }).selectOption("part_time");
    await page.getByText(configured ? "Email setup available" : "Automatic email unavailable", {exact:true}).waitFor();
    if (!configured) await page.getByText("A licensed job feed is required.").waitFor();
    await page.getByLabel("Describe the work").fill("Part-time Philippine web development");
    await page.getByLabel(/Share this public brief/).check();
    await page.getByRole("button", { name: "Preview search" }).click();
  }
  await setup();
  const consent = page.getByLabel(/Send my CV and tailored/);
  assert.equal(await consent.isDisabled(),true);
  await page.getByText("A licensed job feed is required.").waitFor();
  configured = true;
  await setup();
  assert.equal(await consent.isChecked(),false);
  await consent.check();
  const cap = page.getByLabel("Daily application limit");
  assert.equal(await cap.getAttribute("max"),"3");
  await cap.fill("2");
  await page.getByLabel("My CV lists React").check();
  await page.getByLabel(/Allow ChatGPT to assess/).check();
  await page.getByRole("button",{ name: "Start auto-apply" }).click();
  await page.getByText("Manual portal only · 1").waitFor();
  assert.deepEqual(body.auto_apply,{ channel: "email", daily_cap: 2 });
  assert.equal(body.sending,true);
  assert.equal(body.searches,3);
  await page.getByRole("button",{ name: "Stop auto-apply" }).click();
  await page.getByText("Stopped",{ exact: true }).waitFor();
});
