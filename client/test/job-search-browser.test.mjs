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
  let state = "ready", failure;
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
      return reply({ state, searchLimit: state === "ready" ? 0 : 3, searched: 1, analyzed: 1, limit: 10, failure,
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
  await page.getByRole("button", { name: "Preview search" }).click();
  await page.getByText(/Web Developer · React Developer/).waitFor();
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
  assert.equal(writes.length, 5);
});
