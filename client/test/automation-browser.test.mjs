import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("local discovery controls preserve an active browser mode and confirm stop and pause separately", browserOptions, async context => {
  const run = { id: "rendered", source_id: "source", source_name: "Fixture board", module: "jobs", method: "browser",
    simulated: true, status: "running", actual_browser_mode: "background", started_at: "2026-12-15T01:00:00Z",
    next_check_at: null, accepted_count: 0, incomplete_count: 0, duplicate_count: 0, rejected_count: 0, reason: null };
  const read = { version: 1, browser_mode: "background", discovery_paused: false, status: "running", active_worker_count: 1,
    as_of: "2026-12-15T01:00:00Z", last_completed_at: null, active_runs: [run], activity: [run] };
  const source = { id: "source", version: 1, name: "Fixture board", scope: "Test employer", module: "jobs",
    method: "browser", simulated: true, enabled: false, coverage: "unverified", health: "disabled",
    interval_minutes: 60, last_attempt_at: null, last_success_at: null, next_check_at: null };
  const { page } = await startBrowserFixture(context, ({ request, path, reply }) => {
    if (path === "/automation" && request.method() === "PATCH") {
      const { expected_version, ...patch } = request.postDataJSON();
      assert.equal(expected_version, read.version);
      Object.assign(read, patch, { version: read.version + 1 });
      if (patch.discovery_paused === true) read.status = "pausing";
      return reply(read);
    }
    if (path === "/automation") return reply(read);
    if (path === "/automation/runs/rendered/stop") {
      run.status = "stopping";
      return reply({ status: "requested" }, 202);
    }
    if (path === "/discovery/sources") {
      return reply({ items: [source], auto_send_rules: ["Test Auto-Send rule"], next_cursor: null });
    }
    return reply({ error: { message: "Unexpected request" } }, 404);
  }, undefined, { local: true });

  await page.goto("/automation");
  const visible = page.getByRole("radio", { name: "Visible on this Mac" });
  await visible.press("Space");
  await page.waitForFunction(() => document.querySelector('input[name="browser-mode"]:checked')?.closest("label")
    ?.textContent.includes("Visible"));
  assert.equal(await page.getByRole("button", { name: "Show Browser" }).count(), 0);
  await page.getByRole("button", { name: "Pause discovery" }).press("Enter");
  await page.getByText(/Pausing · 1 active/).waitFor();
  await page.getByRole("button", { name: "Stop run for Fixture board" }).press("Enter");
  await page.getByText(/Stop requested/).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll("button")]
    .some(button => button.getAttribute("aria-label") === "Stop run for Fixture board" && button.disabled));
  await page.getByRole("link", { name: "Manage discovery sources" }).click();
  await page.getByText(/unverified coverage/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Enable source" }).isDisabled(), true);
  await page.getByRole("checkbox", { name: /Test Auto-Send rule/ }).press("Space");
  assert.equal(await page.getByRole("button", { name: "Enable source" }).isEnabled(), true);
});

test("the source view displays incomplete alerts with evidence links", browserOptions, async context => {
  const source = { id: "linkedin", name: "LinkedIn alert fixture", version: 1, module: "jobs", method: "alert",
    scope: "Test notification", enabled: true, simulated: true, coverage: "limited", health: "ready",
    interval_minutes: null, last_attempt_at: null, last_success_at: null, last_delivery_at: null, next_check_at: null };
  const { page } = await startBrowserFixture(context, ({ path, reply }) => {
    if (path === "/profile") return reply({ user_id: "local", active_cv_version_id: null });
    if (path === "/discovery/sources") return reply({ items: [source], next_cursor: null, auto_send_rules: [] });
    if (path === "/discovery/sources/linkedin/previews") return reply({ items: [{
      id: "preview", title: "Web intern", employer: "Fixture Employer", link: "https://linkedin.example.test/jobs/view/21",
      received_at: "2026-12-15T00:00:00Z", reason: "insufficient_requirements",
    }], next_cursor: null });
    return reply({ error: { message: "Unexpected request" } }, 404);
  }, undefined, { local: true });
  await page.goto("/sources");
  await page.getByRole("button", { name: "Show incomplete job alerts" }).press("Enter");
  assert.equal(await page.getByRole("link", { name: "Web intern" }).getAttribute("href"),
    "https://linkedin.example.test/jobs/view/21");
  assert.equal(await page.getByText(/Missing requirements/).count(), 1);
});

test("local group registration needs confirmation and leaves the new source disabled", browserOptions, async context => {
  const url = "https://www.facebook.com/groups/12345/";
  const sources = [];
  const { page } = await startBrowserFixture(context, ({ path, request, reply }) => {
    if (path === "/profile") return reply({ active_cv_version_id: null });
    if (path === "/discovery/sources") return reply({ items: sources, next_cursor: null, auto_send_rules: [] });
    if (path === "/discovery/facebook-groups") {
      assert.equal(request.method(), "POST");
      assert.deepEqual(request.postDataJSON(), { url, authorized: true });
      sources.push({ id: "group", version: 1, module: "facebook", method: "browser", enabled: false,
        scope: url, name: "Facebook · 12345", health: "disabled", coverage: "unverified", interval_minutes: 60 });
      return reply({ id: "group" });
    }
    return reply({ error: { message: "Unexpected request" } }, 404);
  }, undefined, { local: true });
  await page.goto("/sources?module=facebook");
  await page.getByLabel("Group URL").fill(url);
  const add = page.getByRole("button", { name: "Add group" });
  await add.click();
  assert.equal(sources.length, 0);
  await page.getByRole("checkbox", { name: /permission from Meta/ }).check();
  await add.click();
  await page.getByText(/Group registered/).waitFor();
  await page.getByRole("button", { name: "Enable source" }).waitFor();
  assert.equal(sources.length, 1);
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
});

test("job boards require permission, keep the sending warning and link recent listings", browserOptions, async context => {
  const board = { id: "board", name: "JobStreet PH", version: 1, module: "jobs", method: "browser",
    scope: "Part-time web developers", enabled: false, simulated: false, coverage: "unverified", health: "disabled",
    interval_minutes: 60, last_attempt_at: null, last_success_at: null, last_delivery_at: null, next_check_at: null };
  const url = "https://ph.jobstreet.com/job/123";
  const { page } = await startBrowserFixture(context, ({ path, request, reply }) => {
    if (path === "/profile") return reply({ active_cv_version_id: null });
    if (path === "/discovery/sources") return reply({ items: [board], next_cursor: null, auto_send_rules: ["Other rule"] });
    if (path === "/discovery/sources/board") {
      assert.equal(request.method(), "PATCH");
      assert.deepEqual(request.postDataJSON(), { enabled: true, authorized: true, expected_version: 1 });
      board.enabled = true;
      return reply({});
    }
    if (path === "/discovery/sources/board/previews") return reply({ items: [{
      id: "link", title: "Web Developer", employer: "Example", link: url, received_at: "2026-12-17T00:00:00Z",
    }], next_cursor: null });
    return reply({ error: { message: "Unexpected request" } }, 404);
  }, undefined, { local: true });
  await page.goto("/sources?module=jobs");
  const enable = page.getByRole("button", { name: "Enable source" });
  assert.equal(await enable.isDisabled(), true);
  await page.getByLabel(/permission from this platform/).check();
  assert.equal(await enable.isDisabled(), true);
  await page.getByLabel(/I understand these Auto-Send/).check();
  await enable.click();
  await page.getByRole("button", { name: "Pause source" }).waitFor();
  await page.getByRole("button", { name: "Show recent job listings" }).click();
  assert.equal(await page.getByRole("link", { name: "Web Developer", exact: true }).getAttribute("href"), url);
});

test("job sources show retained results and the next eligible check after rate limiting", browserOptions, async context => {
  const next = "2026-12-19T04:00:00Z";
  const last = "2026-12-19T01:00:00Z";
  const board = {id:"linkedin",name:"LinkedIn · Part-time web developers",platform:"linkedin",method:"browser",
    module:"jobs",scope:"Philippines",simulated:false,enabled:true,version:2,health:"deferred",operating_state:"partial",
    coverage:"limited",reason:"provider_throttled",last_accepted_count:2,discovered_count:2,qualified_count:1,
    incomplete_count:0,rejected_count:0,interval_minutes:60,next_check_at:next,last_attempt_at:last,last_listing_at:last,
    diagnostics:{stage:"detail_read",http_status:429,cards:60,details:3,parser:"ph_web_v1"}};
  const {page}=await startBrowserFixture(context,({path,reply})=>{
    if (path==="/profile") return reply({active_cv_version_id:null});
    if (path==="/discovery/sources") return reply({items:[board],next_cursor:null});
    if (path==="/discovery/sources/linkedin/runs") return reply({items:[{
      id:"run",source_name:board.name,status:"partial",started_at:last,accepted_count:2,duplicate_count:0,
      incomplete_count:0,rejected_count:0,reason:"provider_throttled",next_retry_at:next,diagnostics:board.diagnostics,
    }],next_cursor:null});
    return reply({},404);
  },undefined,{local:true});
  await page.goto("/sources?module=jobs");
  await page.getByText("Partial · rate limited",{exact:true}).waitFor();
  await page.getByText("2 saved in the last scan.",{exact:true}).waitFor();
  await page.getByText(/Next check /).waitFor();
  await page.getByRole("button",{name:"Show run history"}).click();
  await page.getByText(/2 accepted.*rate limited/).waitFor();
  await page.getByText(/Next eligible check /).waitFor();
});
