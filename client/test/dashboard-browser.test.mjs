import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("dashboard filters, keeps its snapshot offline, refreshes on focus and opens the tracker drawer by keyboard", browserOptions, async context => {
  const id = randomUUID(), sourceId = randomUUID();
  const zero = { observed: 0, matched: 0, actions: 0, incomplete: 0, active: 0, replied: 0, won: 0, lost: 0, due: 0 };
  const card = { module: "jobs", entity_id: id, event_at: "2026-12-14T16:00:00.000001Z", title: "Board · Frontend intern",
    state: "portal_ready", source_names: ["Approved board"], simulated: false };
  const source = { id: sourceId, module: "jobs", name: "Approved board", simulated: false, health: "ready", coverage: "verified",
    last_success_at: card.event_at, last_delivery_at: null, reason: null, empty_result: true };
  const row = { id, version: 1, company: "Board", role: "Frontend intern", platforms: ["lever"], workflow_state: "portal_ready",
    status: "prospect", status_override: null, match_score: 80, due: "none", follow_up_due_at: null, applied_at: null, created_at: card.event_at };
  let failing = false;
  let label = card.title;
  const { page } = await startBrowserFixture(context, ({ path, reply, url, request }) => {
    assert.equal(request.method(), "GET");
    if (path === "/job-ai") return reply({ state: "complete", searchLimit: 1, searched: 1, limit: 10, analyzed: 1,
      results: { checked: card.event_at, hits: [{}, {}], partial: true, drafted: 1, queued: 0, skipped: 0 } });
    if (path === "/dashboard") {
      if (failing) return reply({ error: { message: "Dashboard service unavailable." } }, 503);
      return reply({ date: url.searchParams.get("date") ?? "2026-12-15", as_of: card.event_at, time_zone: "Asia/Manila",
        counts: { jobs: { live: { ...zero, observed: 1, matched: 1 }, simulated: zero },
          freelancer: { live: zero, simulated: zero }, facebook: { live: zero, simulated: zero } },
        sources: [source], items: [{ ...card, title: label }], next_cursor: null });
    }
    if (path === "/applications") return reply({ items: [], next_cursor: null });
    if (path === `/applications/${id}`) return reply({ application: row, draft: null, sources: [], sent: null,
      prior_applications: [], messages: [], action_items: [], sync_status: "pending", next_message_cursor: null });
    if (path === "/profile") return reply({ user_id: "fixture", time_zone: "Asia/Manila" });
    return reply({}, 404);
  }, undefined, { local: true });

  await page.goto("/dashboard");
  await page.getByRole("heading", { name: "Activity for 2026-12-15" }).waitFor();
  await page.getByText(/0 results/).waitFor();
  await page.getByText(/2 web leads in the latest run/).waitFor();
  await page.getByText(/Partial coverage/).waitFor();
  assert.equal(await page.getByRole("link", { name: "View search and results" }).getAttribute("href"), "/job-search");
  assert.equal(await page.getByRole("definition").filter({ hasText: /^0$/ }).count(), 1);
  await page.setViewportSize({ width: 375, height: 800 });
  await page.getByRole("button", { name: "Open navigation" }).waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.getByRole("navigation", { name: "Workspace" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Automation Center" }).count(), 2);
  await page.getByLabel("Day").fill("2026-12-14");
  await page.getByRole("heading", { name: "Activity for 2026-12-14" }).waitFor();
  assert.equal(await page.getByText(/2 web leads in the latest run/).count(), 0);
  const selectedModule = page.waitForResponse(response => new URL(response.url()).searchParams.get("module") === "jobs");
  await page.getByLabel("Module").selectOption("jobs");
  await selectedModule;
  const selectedSource = page.waitForResponse(response => new URL(response.url()).searchParams.get("source_id") === sourceId);
  await page.getByLabel("Source").selectOption(sourceId);
  await selectedSource;
  await page.getByRole("button", { name: "Today" }).press("Enter");
  await page.getByRole("heading", { name: "Activity for 2026-12-15" }).waitFor();

  await page.context().setOffline(true);
  await page.getByText(/Showing saved data/).waitFor();
  await page.getByRole("link", { name: label }).waitFor();
  failing = true;
  await page.context().setOffline(false);
  await page.getByRole("alert").getByText("Dashboard service unavailable.").waitFor();
  await page.getByText(/Showing saved data/).waitFor();
  await page.waitForFunction(() => document.visibilityState === "visible" && navigator.onLine);
  await page.waitForFunction(() => [...document.querySelectorAll("button")]
    .some(button => button.textContent === "Refresh dashboard" && !button.disabled));
  failing = false;
  label = "Board · Latest committed role";
  const focusRefresh = page.waitForResponse(response => new URL(response.url()).pathname === "/api/v1/dashboard" && response.ok());
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await focusRefresh;
  await page.getByRole("link", { name: label }).press("Enter");
  await page.waitForURL(`**/tracker?application=${id}`);
  const drawer = page.getByRole("dialog", { name: "Board" });
  await drawer.waitFor();
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  await page.waitForURL("**/tracker");
  await page.waitForFunction(() => document.activeElement?.textContent === "Application tracker");

  label = "Board · Committed while away";
  await page.getByRole("link", { name: "Dashboard" }).press("Enter");
  await page.getByRole("link", { name: label }).waitFor();

  await page.clock.install();
  // Mount after installing the test clock so the query interval is controlled.
  await page.getByRole("link", { name: "Tracker" }).press("Enter");
  await page.getByRole("heading", { name: "Application tracker" }).waitFor();
  // A cached card can render before the remount fetch settles and starts a new interval.
  label = "Board · Refreshed after remount";
  await page.getByRole("link", { name: "Dashboard" }).press("Enter");
  await page.getByRole("link", { name: label }).waitFor();
  label = "Board · Committed with dashboard open";
  await page.clock.fastForward(46_000);
  await page.getByRole("link", { name: label }).waitFor();
});
