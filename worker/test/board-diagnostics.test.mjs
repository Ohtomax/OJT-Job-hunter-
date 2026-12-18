import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSourceCatalog } from "@ojt-job-hunter/server/source-catalog";
import { createJobSearchAdapter, jobSearchCatalog } from "../dist/adapters/job-search-pages.js";
import { createSourceReader } from "../dist/adapters/source-http.js";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { parseJobAlert, jobMailFragment } from "../dist/adapters/job-alert.js";

const [linkedin, street] = parseSourceCatalog(jobSearchCatalog);
const card = id => `<article data-job-id="${id}"><a data-automation="jobTitle" href="/job/${id}">Node.js Developer</a>
  <span data-automation="jobCompany">Example</span><span data-automation="jobLocation">Philippines</span></article>`;
const description = '<div data-automation="jobAdDetails">Parttime, work from home. Required skills: React.</div>';

// A fake navigation hands the confined reader only its registered main document.
async function launch() {
  let route, body;
  const page = {
    on() {}, once() {}, isClosed: () => false, content: () => body,
    async goto(url) {
      await route({ request: () => ({ url: () => url, method: () => "GET", isNavigationRequest: () => true,
        resourceType: () => "document" }), fulfill: data => { body = data.body; }, abort: async () => {} });
      if (!body) throw Error("document unavailable");
    },
  };
  return { browser: { isConnected: () => true, async newContext(options) {
    assert.equal(options.javaScriptEnabled, false);
    return { newPage: () => page, on() {}, routeWebSocket() {}, route: (_, handler) => { route = handler; } };
  } }, close: async () => {} };
}
const scan = (policy, read) => createJobSearchAdapter(policy, read, launch).fetchPage({}, null, undefined, { mode: "background", attach() {} });

test("refused job indexes retain only safe HTTP status and failure stage", async () => {
  for (const status of [401, 403, 429, 302]) {
    const read = createSourceReader({ resolve: async () => [{ address: "93.184.216.34", family: 4 }],
      open: async () => ({ response: { status, headers: new Headers({ "retry-after": "90" }), body: null }, close: async () => {} }) });
    await assert.rejects(scan(street, read), error => {
      assert.equal(error.diagnostics.stage, "index_read");
      assert.equal(error.diagnostics.http_status, status);
      assert.equal(error.retrySeconds, status === 429 ? 90 : null);
      assert.equal(error.code, status === 429 ? "provider_throttled" : status === 302 ? "source_redirect_denied" : "provider_authorization_required");
      return true;
    });
  }
});

test("LinkedIn unknown structure, invalid identities and explicit empty state differ", async () => {
  for (const [html, stage] of [["<main>Unknown</main>", "index_cards"],
    ['<ul class="jobs-search__results-list"><li class="base-search-card"></li></ul>', "index_identity"]]) {
    await assert.rejects(scan(linkedin, async () => html), error => {
      assert.equal(error.code, "browser_layout_unavailable");
      assert.equal(error.diagnostics.stage, stage);
      return true;
    });
  }
  const page = await scan(linkedin, async () => '<div class="jobs-search-no-results-banner"></div>');
  assert.equal(page.diagnostics.cards, 0);
  assert.equal(page.listings.length, 0);
});

test("a detail barrier keeps validated observations, suspends further reads and drops raw content", async () => {
  const calls = [];
  const page = await scan(street, async (_, url) => {
    calls.push(url.pathname);
    if (calls.length === 1) return card(1) + card(2) + card(3);
    if (calls.length === 2) return description;
    return "<main>Unrecognized private markup</main>";
  });
  assert.equal(calls.length, 3);
  assert.equal(page.listings.length, 1);
  assert.equal(page.listings[0].work_mode, "remote");
  assert.equal(page.diagnostics.stage, "detail_body");
  assert.equal(page.diagnostics.barrier, "browser_layout_unavailable");
  assert.equal(page.diagnostics.details, 2);
  assert.doesNotMatch(JSON.stringify(page.diagnostics), /private/);
});

test("detailed mail only normalizes explicit, unambiguous work arrangements", () => {
  const policy = alertSources(true).find(s => s.policy.id === "jobstreet_mail_ph").policy;
  for (const [where, mode] of [["Philippines (Remote)", "remote"], ["Hybrid", "hybrid"], ["On-site", "onsite"],
    ["Remote or onsite", null], ["Not remote", null], ["Philippines", null]]) {
    const content = jobMailFragment("jobstreet", "", "Title: Node.js Developer\nEmployer: Example\nListing: https://ph.jobstreet.com/job/123\nLocation: " +
      where + "\nDescription: Part time. Required skills: React, SQL.");
    const [row] = parseJobAlert(policy, { format: "text", content }).observations;
    assert.equal(row.work_mode, mode, where);
    assert.equal(row.availability, "unknown");
  }
});

test("a confirmed closure requires consistent identity, never mere absence", async () => {
  const page = await scan(street, async (_, url) => {
    if (!url.pathname.startsWith("/job/")) return card(1) + card(2);
    return (url.pathname.endsWith("2") ? '<link rel="canonical" href="https://ph.jobstreet.com/job/3">' : "") +
      '<div data-automation="expiredJob"></div>';
  });
  assert.equal(page.diagnostics.skipped, 1);
  assert.equal(page.listings.length, 1);
  assert.equal(page.listings[0].listing_id, "1");
  assert.equal(page.listings[0].availability, "closed");
});

test("timeouts remain transient, authentication and challenge barriers stop immediately", async () => {
  await assert.rejects(scan(linkedin, async () => { throw new DOMException("Fixture deadline", "TimeoutError"); }),
    { code: "provider_timeout", retrySeconds: 60 });
  for (const [content, expected] of [['<input type="password">', "browser_login_required"],
    ['<div id="captcha"></div>', "browser_challenge"]]) {
    let calls = 0;
    await assert.rejects(scan(street, async () => ++calls === 1 ? card(1) + card(2) : content),
      { code: expected, retrySeconds: null });
    assert.equal(calls, 2);
  }
});

test("a tracking-only link never contributes a job or activates an outbound read", () => {
  const policy = alertSources(true).find(s => s.policy.id === "linkedin_mail_ph").policy;
  const inert = jobMailFragment("linkedin", '<div class="job-alert-card"><a class="job-title" ' +
    'href="https://redirect.example.test/private">Web Developer</a><span class="company-name">Example</span></div>', "");
  assert.equal(inert, "Incomplete job notification");
  const rejection = parseJobAlert(policy, { format: "text", content: inert });
  assert.equal(rejection.skipped, 1);
  assert.deepEqual(rejection.observations, []);
  assert.deepEqual(rejection.previews, []);
});
