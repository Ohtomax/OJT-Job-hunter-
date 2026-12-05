import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("the tracker sends server filters and cursors, handles outages, and edits the current outcome version", browserOptions, async context => {
  const id = randomUUID(), otherId = randomUUID();
  let row = { id, version: 1, company: "Fixture Labs", role: "Platform Intern", platforms: ["linkedin", "jobstreet"],
    method: "direct_email", workflow_state: "sent", status: "applied", status_override: null, match_score: 93,
    applied_at: "2026-12-04T16:30:00Z", follow_up_due_at: "2026-12-05T10:00:00Z", due: "today", created_at: "2026-12-01T00:00:00Z" };
  const next = { ...row, id: otherId, company: "Other Labs", status: "prospect", workflow_state: "draft_pending", applied_at: null };
  const queries = [], edits = [];
  let outage = true;
  let releaseInitial;
  const initial = new Promise(resolve => { releaseInitial = resolve; });
  const { page, signIn } = await startBrowserFixture(context, async ({ user, path, url, request, reply }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply(fixtureProfile(user));
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/applications") {
      const parameters = Object.fromEntries(url.searchParams);
      queries.push(parameters);
      if (outage) { await initial; outage = false; return reply({ error: { message: "Tracker unavailable." } }, 503); }
      if (parameters.q === "no results") return reply({ items: [], next_cursor: null });
      if (parameters.cursor === "fixture-next") return reply({ items: [next], next_cursor: null });
      return reply({ items: [row], next_cursor: parameters.q ? null : "fixture-next" });
    }
    if (path === `/applications/${id}/status`) {
      const input = request.postDataJSON();
      edits.push(input);
      if (input.expected_version !== row.version) return reply({ error: { message: "This application changed. Refresh and try again." } }, 409);
      row = { ...row, version: row.version + 1, status_override: input.status_override, status: input.status_override ?? "interview_invite" };
      return reply(row);
    }
    return reply({}, 404);
  });

  await signIn();
  await page.getByRole("link", { name: "Tracker", exact: true }).press("Enter");
  await page.getByText("Loading applications…", { exact: true }).waitFor();
  releaseInitial();
  await page.getByText("Tracker unavailable.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Retry", exact: true }).press("Enter");
  const grid = page.getByRole("table", { name: "Applications", exact: true });
  await grid.getByText("Fixture Labs", { exact: true }).waitFor();
  await grid.getByText("Due today", { exact: true }).waitFor();
  assert.equal(await grid.locator(`time[datetime="${row.applied_at}"]`).count(), 1);
  assert.equal(await grid.getByRole("columnheader", { name: "Date added" }).getAttribute("aria-sort"), "descending");
  const sorted = page.waitForResponse(response => response.url().includes("sort=company") && response.ok());
  await page.getByRole("button", { name: "Company", exact: true }).press("Enter");
  await sorted;
  assert.equal(await grid.getByRole("columnheader", { name: "Company" }).getAttribute("aria-sort"), "ascending");
  await page.getByRole("button", { name: "Next page", exact: true }).press("Enter");
  await grid.getByText("Other Labs", { exact: true }).waitFor();
  assert.equal(queries.at(-1).cursor, "fixture-next");
  assert.equal(await grid.getByRole("button", { name: /Edit status/ }).count(), 0);
  await page.getByRole("button", { name: "Previous page", exact: true }).press("Enter");
  await grid.getByText("Fixture Labs", { exact: true }).waitFor();

  const search = page.getByLabel("Search company or role");
  await search.fill("Fixture");
  await page.getByLabel("Platform", { exact: true }).fill("JobStreet");
  await page.getByLabel("Follow-up timing").selectOption("today");
  await page.getByText("More filters", { exact: true }).press("Enter");
  await page.getByLabel("Minimum score").fill("80");
  await page.getByLabel("Applied from").fill("2026-12-05");
  await page.getByLabel("Applied through").fill("2026-12-05");
  const filtered = page.waitForResponse(response => response.url().includes("q=Fixture") && response.ok());
  await page.getByRole("button", { name: "Apply filters" }).press("Enter");
  await filtered;
  assert.deepEqual(queries.at(-1), { q: "Fixture", platform: "jobstreet", due: "today", min_score: "80", applied_from: "2026-12-05",
    applied_to: "2026-12-05", sort: "company", direction: "asc" });
  await search.fill("no results");
  await search.press("Enter");
  await page.getByText("No applications match these filters.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Clear filters" }).press("Enter");
  await grid.getByText("Fixture Labs", { exact: true }).waitFor();

  const edit = grid.getByRole("button", { name: /Edit status for Fixture Labs/ });
  await edit.press("Enter");
  await grid.getByRole("combobox", { name: /Outcome for Fixture Labs/ }).selectOption("withdrawn");
  row = { ...row, version: 2, status: "interview_invite" };
  await grid.getByRole("button", { name: "Save", exact: true }).press("Enter");
  await grid.getByText("This application changed. Refresh and try again.", { exact: true }).waitFor();
  await grid.getByRole("button", { name: "Reload latest rows", exact: true }).press("Enter");
  await grid.getByText("Interview invite", { exact: true }).waitFor();
  await edit.press("Enter");
  await grid.getByRole("combobox", { name: /Outcome for Fixture Labs/ }).selectOption("withdrawn");
  await grid.getByRole("button", { name: "Save", exact: true }).press("Enter");
  await grid.getByText("Status saved.", { exact: true }).waitFor();
  assert.equal(row.status_override, "withdrawn");
  await edit.press("Enter");
  await grid.getByRole("combobox", { name: /Outcome for Fixture Labs/ }).selectOption("");
  await grid.getByRole("button", { name: "Save", exact: true }).press("Enter");
  await grid.getByText("Interview invite", { exact: true }).waitFor();
  assert.deepEqual(edits, [{ expected_version: 1, status_override: "withdrawn" }, { expected_version: 2, status_override: "withdrawn" },
    { expected_version: 3, status_override: null }]);
});
