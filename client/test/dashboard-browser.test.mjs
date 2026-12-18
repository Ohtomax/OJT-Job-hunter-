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

test("board discovery exposes each channel, evidence, keyboard filters and explicit notice acknowledgement", browserOptions, async context => {
  const id = randomUUID(), at = "2026-12-18T01:00:00Z";
  const counters = { observed: 0, matched: 0, actions: 0, incomplete: 0, active: 0, replied: 0, won: 0, lost: 0, due: 0 };
  const counts = Object.fromEntries(["jobs", "freelancer", "facebook"].map(key => [key, { live: counters, simulated: counters }]));
  const base = { module: "jobs", enabled: true, coverage: "unverified", last_listing_at: null, version: 1,
    discovered_count: 0, qualified_count: 0, rejected_count: 0, incomplete_count: 0 };
  const sources = [
    { ...base, id: randomUUID(), name: "JobStreet PH", method: "browser", operating_state: "blocked",
      reason: "provider_authorization_required", diagnostics: { stage: "index", http_status: 403, cards: 0, details: 0, parser: "test" },
      recovery_action: "Review permission before retrying." },
    { ...base, id: randomUUID(), name: "JobStreet alerts", method: "alert", operating_state: "waiting" },
    { ...base, id: randomUUID(), name: "LinkedIn", method: "browser", operating_state: "scheduled",
      coverage: "verified", last_listing_at: at, discovered_count: 1, qualified_count: 1 },
    { ...base, id: randomUUID(), name: "LinkedIn alerts", method: "alert", operating_state: "partial" },
  ];
  const posting = { id, title: "Node.js Developer", company: "Example", platform: "linkedin", methods: ["browser"],
    status: "qualified", score: 85, ai_state: "recommend", verification: "verified", posted_at: null, work_mode: "remote",
    employment_type: "part_time", notice_at: at, listing_url: "https://www.linkedin.com/jobs/view/99" };
  let acknowledged = false, filtered = false, stale = false;
  const { page } = await startBrowserFixture(context, ({ path, request, reply, url }) => {
    if (path === "/dashboard") return reply({ date: "2026-12-18", as_of: at, time_zone: "Asia/Manila", counts,
      sources, items: [], discovery: { retained: 1, first_seen: 1, qualified: 1, pending: 0, recommended: 1,
        duplicates: 2, expired: 0, incomplete: 0, unread: acknowledged ? 0 : 1 } });
    if (path === "/job-ai") return reply({ state: "complete", searchLimit: 1, searched: 1, limit: 10, analyzed: 0,
      results: { checked: at, hits: [], partial: false, drafted: 0, queued: 0, skipped: 0 } });
    if (path === "/discovery/jobs") {
      if (stale) return reply({ error: { message: "Results unavailable." } }, 503);
      filtered = url.searchParams.get("q") === "Node.js" && url.searchParams.get("work_mode") === "remote"
        && url.searchParams.get("sort") === "ai";
      return reply({ items: [posting], as_of: at });
    }
    if (path === `/discovery/jobs/${id}`) return reply({ ...posting, first_seen_at: at, last_seen_at: at,
      reason: "meets_criteria", sources: ["LinkedIn"], evidence: { threshold: 70, hard_checks: { remote: true },
        matched_skills: ["TypeScript"], missing_skills: ["Postgres"], concerns: [], experience_references: ["Project 1"] },
      assessment: { summary: "Skills supported", concerns: "Check availability", gaps: "Postgres",
        matches: [{ requirement: "Build APIs", evidence: "Created an API in TypeScript." }] } });
    if (path === "/discovery/notices") return reply({ as_of: at,
      items: acknowledged && url.searchParams.get("unread") ? [] : [{ ...posting, read_at: acknowledged ? at : null }] });
    if (path === `/discovery/notices/${id}`) {
      assert.equal(request.method(), "PATCH");
      assert.deepEqual(request.postDataJSON(), { read: true });
      acknowledged = true;
      return reply({ id, read_at: at });
    }
    return reply({}, 404);
  }, undefined, { local: true });

  await page.goto("/dashboard");
  await page.getByText("Waiting for first delivery").waitFor();
  await page.getByText(/index · HTTP 403/).waitFor();
  await page.getByText("Review permission before retrying.").waitFor();
  await page.getByRole("button", { name: posting.title }).waitFor();
  assert.equal(await page.getByRole("link", { name: /Original posting/ }).getAttribute("href"), posting.listing_url);
  await page.setViewportSize({ width: 375, height: 800 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await page.getByLabel("Find a job").fill("Node.js");
  await page.getByLabel("Order by").selectOption("ai");
  await page.getByText("More filters").press("Enter");
  await page.getByLabel("Work mode").selectOption("remote");
  await page.getByRole("button", { name: "Search jobs" }).press("Enter");
  await page.getByRole("button", { name: posting.title }).waitFor();
  assert.equal(filtered, true);
  stale = true;
  await page.getByRole("button", { name: "Refresh dashboard" }).press("Enter");
  await page.getByText("Results may be outdated.").waitFor();
  await page.getByRole("button", { name: posting.title }).waitFor();
  stale = false;
  await page.getByRole("button", { name: "Unread (1)" }).press("Enter");
  await page.getByRole("button", { name: /Node.js Developer · Example/ }).press("Enter");
  const drawer = page.getByRole("dialog", { name: posting.title });
  await drawer.getByText("Created an API in TypeScript.").waitFor();
  await drawer.getByText("Eligibility checks").press("Enter");
  await drawer.getByText("remote · Met").waitFor();
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  assert.equal(acknowledged, false);
  await page.getByRole("button", { name: "Mark read" }).press("Enter");
  await page.getByRole("button", { name: "Unread (0)" }).waitFor();
  await page.getByText("No notices in this view.").waitFor();
  await page.getByRole("button", { name: "All notices" }).press("Enter");
  await page.getByText("Read", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Mark read" }).count(), 0);
});
