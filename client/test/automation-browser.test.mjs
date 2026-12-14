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
