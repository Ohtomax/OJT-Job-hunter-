import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("automatic analysis requires consent and preserves unsaved edits when a suggestion arrives", browserOptions, async context => {
  const id = "20650000-0000-4000-a000-000000000001";
  const lead = { id, title: "WordPress booking website", decision: "matched", state: "new", version: 1,
    module: "freelancer", contact_instruction: "proposal", excerpt: "Need a booking website in WordPress.",
    draft: { text: "A saved proposal", origin: "user", needs_review: false } };
  const review = { fit: "strong", need: "A booking site.", evidence: "booking website in WordPress",
    skills: ["WordPress"], gap: "The calendar provider is unclear.", rationale: "WordPress is a skill in common.",
    draft: "Hi! A WordPress booking form could show free slots. Which calendar do you use?" };
  const writes = [];
  let status = { state: "ready", completed: 0, skipped: 0, attempted: 0, limit: 0 };
  const { page } = await startBrowserFixture(context, ({ request, path, reply }) => {
    if (request.method() !== "GET") writes.push([request.method(), path, request.postDataJSON()]);
    if (path === "/chatgpt/connection") return reply({ enabled: true, connected: true, connecting: false });
    if (path === "/lead-ai/freelancer") {
      if (request.method() === "POST") status = { ...status, state: "watching", limit: 2 };
      if (request.method() === "DELETE") status = { ...status, state: "stopped" };
      return reply(status);
    }
    if (path === "/leads") return reply({ items: [lead], next_cursor: null });
    if (path === "/leads/" + id) {
      if (request.method() === "PATCH") {
        lead.draft.text = request.postDataJSON().draft_text;
        lead.version++;
      }
      return reply(lead);
    }
    return reply({}, 404);
  }, undefined, { local: true });
  await page.goto("/freelancer");
  await page.locator(".lead-automation summary").click();
  const start = page.getByRole("button", { name: "Start automatic analysis" });
  await start.click();
  assert.deepEqual(writes, []);
  await page.getByLabel(/Skills to share/).fill("WordPress, React");
  await page.getByLabel(/Request cap/).fill("2");
  await page.getByLabel(/I authorize/).check();
  await start.click();
  await page.getByRole("button", { name: "Stop analysis" }).waitFor();
  assert.deepEqual(writes, [["POST", "/lead-ai/freelancer", { consent: true, skills: ["WordPress", "React"], limit: 2 }]]);
  await page.getByRole("link", { name: lead.title }).click();
  const editor = page.locator("#lead-draft");
  await editor.fill("An unfinished change");
  Object.assign(lead, { ai_fit: review.fit, analysis: review, version: 2 });
  status = { ...status, attempted: 1, completed: 1 };
  await page.getByText(review.gap).waitFor();
  await page.getByText("AI · strong fit").waitFor();
  assert.equal(await editor.inputValue(), "An unfinished change");
  await page.getByRole("button", { name: "Use suggestion in editor" }).click();
  assert.equal(await editor.inputValue(), review.draft);
  assert.equal(writes.length, 1);
  await page.getByRole("button", { name: "Save draft" }).click();
  await page.getByText("Lead updated.").waitFor();
  assert.deepEqual(writes[1], ["PATCH", "/leads/" + id, { expected_version: 2, draft_text: review.draft }]);
  await page.getByRole("button", { name: "Stop analysis" }).click();
  await start.waitFor();
  assert.deepEqual(writes[2].slice(0, 2), ["DELETE", "/lead-ai/freelancer"]);
  assert.equal(writes.length, 3);
});

test("Facebook analysis handles disabled setup, separate opt-in and usage limits on mobile", browserOptions, async context => {
  let state = "disabled";
  const writes = [];
  const { page } = await startBrowserFixture(context, ({ request, path, reply }) => {
    if (request.method() !== "GET") writes.push(path);
    if (path === "/chatgpt/connection") return reply({ enabled: true, connected: state !== "disconnected", connecting: false });
    if (path === "/lead-ai/facebook") {
      if (request.method() === "POST") state = "usage_limit";
      return reply({ state, completed: 0, skipped: 0, attempted: 0, limit: 0 });
    }
    if (path === "/leads") return reply({ items: [], next_cursor: null });
    return reply({}, 404);
  }, undefined, { local: true });
  await page.setViewportSize({ width: 375, height: 810 });
  for (state of ["disabled", "disconnected", "ready"]) {
    await page.goto("/facebook");
    await page.locator(".lead-automation summary").click();
    if (state === "disabled") await page.getByText("CHATGPT_PLUS_LOCAL=1").waitFor();
    if (state === "disconnected") await page.getByRole("button", { name: "Connect ChatGPT", exact: true }).waitFor();
  }
  await page.getByLabel(/I authorize sharing permitted Facebook requests/).check();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.getByRole("button", { name: "Start automatic analysis" }).click();
  await page.getByText("ChatGPT usage limit reached").waitFor();
  assert.deepEqual(writes, ["/lead-ai/facebook"]);
});

test("Freelancer shows the failure, retry cost and a working stop button on mobile", browserOptions, async context => {
  let state = "unavailable";
  const writes = [];
  const { page } = await startBrowserFixture(context, ({ request, path, reply }) => {
    if (path === "/chatgpt/connection") return reply({ enabled: true, connected: true, connecting: false });
    if (path === "/leads") return reply({ items: [], next_cursor: null });
    if (path === "/lead-ai/freelancer") {
      if (request.method() !== "GET") writes.push(request.method());
      if (request.method() === "POST") state = "retrying";
      if (request.method() === "DELETE") state = "stopped";
      return reply({ state, failure: state === "stopped" ? undefined : "timeout",
        completed: 1, attempted: 2, skipped: 0, limit: 10 });
    }
    return reply({}, 404);
  }, undefined, { local: true });
  await page.setViewportSize({ width: 375, height: 810 });
  await page.goto("/freelancer");
  const summary = page.locator(".lead-automation summary");
  await summary.getByText("ChatGPT request timed out").waitFor();
  await summary.click();
  await page.getByText(/more than two minutes/).waitFor();
  await page.getByText(/Each retry counts/).waitFor();
  await page.getByLabel(/I authorize/).check();
  await page.getByRole("button", { name: "Start automatic analysis" }).click();
  await page.getByText(/One retry is scheduled/).waitFor();
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
  await page.getByRole("button", { name: "Stop analysis" }).click();
  await summary.getByText("Stopped", { exact: true }).waitFor();
  assert.match(await summary.innerText(), /1 analyzed/);
  assert.deepEqual(writes, ["POST", "DELETE"]);
});
