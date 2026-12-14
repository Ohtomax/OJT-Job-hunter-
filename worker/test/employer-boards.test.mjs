import assert from "node:assert/strict";
import { test } from "node:test";
import { createLeverAdapter } from "../dist/adapters/lever.js";
import { createGreenhouseAdapter } from "../dist/adapters/greenhouse.js";

const filters = { titles: [], locations: [], workModes: [], requiredKeywords: [], excludedKeywords: [] };
const policy = {
  id: "lever_example_eu", name: "Example Employer", platform: "lever", method: "api", requests_per_minute: 4,
  targets: [{ origin: "https://api.eu.lever.co", path: "/v0/postings/example" }],
  links: [{ origin: "https://jobs.eu.lever.co", path_prefix: "/example" }],
};
const listing = {
  id: "one", text: "Frontend Developer Intern", categories: { location: "Manila", allLocations: ["Manila", "Cebu"] },
  workplaceType: "remote", descriptionPlain: "Build websites.", lists: [{ text: "Requirements", content: "<li>TypeScript</li>" }],
  hostedUrl: "https://jobs.eu.lever.co/example/one?ref=jobboard", applyUrl: "https://jobs.eu.lever.co/example/one/apply",
};

test("Lever maps one employer and region, validates links and advances offsets after a bounded page", async () => {
  const requests = [];
  const adapter = createLeverAdapter(policy, async (_targets, url) => {
    requests.push(url.href);
    return JSON.stringify(url.searchParams.get("skip") === "0"
      ? [listing, ...Array.from({ length: 99 }, () => listing)]
      : [{ ...listing, id: "two", applyUrl: "https://other.example.test/application" }]);
  });
  const first = await adapter.fetchPage(filters, null);
  assert.equal(first.nextCursor, "100");
  const second = await adapter.fetchPage(filters, first.nextCursor);
  assert.equal(second.nextCursor, null);
  assert.deepEqual(requests.map(url => new URL(url).searchParams.get("skip")), ["0", "100"]);
  const row = first.listings[0];
  assert.equal(row.company, "Example Employer");
  assert.equal(row.location, "Manila, Cebu");
  assert.equal(row.work_mode, "remote");
  assert.match(row.description, /TypeScript/);
  assert.equal(row.listing_url, "https://jobs.eu.lever.co/example/one");
  assert.equal(row.portal_url, "https://jobs.eu.lever.co/example/one/apply");
  assert.equal(second.listings[0].portal_url, undefined);
  assert.equal(row.recruiter_email, undefined);
  assert.equal(row.posted_at, undefined);
});

test("Lever distinguishes invalid provider data and invalid cursors from an empty board", async () => {
  const adapter = createLeverAdapter(policy, async () => '{"error":"unexpected body"}');
  await assert.rejects(adapter.fetchPage(filters, "0x10"), error => error.code === "invalid_feed_cursor");
  await assert.rejects(adapter.fetchPage(filters, null), error => error.code === "invalid_feed");
  assert.deepEqual(await createLeverAdapter(policy, async () => "[]").fetchPage(filters, null),
    { listings: [], nextCursor: null });
});

test("Greenhouse replays bounded snapshots and restarts if a board changes between pages", async () => {
  const board = {
    ...policy, id: "greenhouse_example", platform: "greenhouse",
    targets: [{ origin: "https://boards-api.greenhouse.io", path: "/v1/boards/example/jobs" }],
    links: [{ origin: "https://job-boards.greenhouse.io", path_prefix: "/example/jobs" }],
  };
  const rows = Array.from({ length: 105 }, (_, i) => ({
    id: i + 100, title: `Role ${i}`, updated_at: "2026-12-15T10:00:00Z", content: "&lt;p&gt;Build websites&lt;/p&gt;",
    location: { name: "Manila" }, absolute_url: `https://job-boards.greenhouse.io/example/jobs/${i + 100}`,
  }));
  let response = rows;
  const adapter = createGreenhouseAdapter(board, async (_targets, url) => {
    assert.equal(url.searchParams.get("content"), "true");
    return JSON.stringify({ jobs: response, meta: { total: response.length } });
  });
  const first = await adapter.fetchPage(filters, null);
  assert.equal(first.listings.length, 100);
  assert.match(first.nextCursor, /^[\da-f]{64}:100$/);
  assert.equal(first.listings[0].description, "Build websites");
  assert.equal(first.listings[0].posted_at, undefined);
  const last = await adapter.fetchPage(filters, first.nextCursor);
  assert.equal(last.listings.length, 5);
  assert.equal(last.nextCursor, null);
  response = [...rows, { ...rows[0], id: 300, title: "Changed snapshot" }];
  const restarted = await adapter.fetchPage(filters, first.nextCursor);
  assert.equal(restarted.listings.length, 100);
  assert.notEqual(restarted.nextCursor, first.nextCursor);
  response = [];
  assert.deepEqual(await adapter.fetchPage(filters, null), { listings: [], nextCursor: null });
});
