import assert from "node:assert/strict";
import { test } from "node:test";
import { citedJobs, liveLicenses, mergeHits, postingUrl, searchWeb } from "../dist/modules/job-ai/web-search.js";

const url = "https://job-boards.greenhouse.io/newcompany/jobs/12345";
const citation = { type: "url_citation", title: "Web developer at New Company", url };
const call = { type: "web_search_call", status: "completed", action: { type: "search" } };
const items = (...annotations) => [call, { type: "message", role: "assistant", content: [{ type: "output_text", annotations }] }];

test("a web call and authenticated response annotations are required even for plausible vacancy text", () => {
  assert.throws(() => citedJobs({ text: url, items: [] }), { code: "search_unavailable" });
  assert.throws(() => citedJobs({ text: "NO_MATCHES", items: [{ ...call, status: "failed" }] }));
  assert.throws(() => citedJobs({ text: url, items: items() }), { code: "missing_citations" });
  assert.deepEqual(citedJobs({ text: "NO_MATCHES", items: [call] }), { hits: [], partial: false });
  const result = citedJobs({ text: "jobs", items: items(citation, { ...citation, url: url+"?source=mail" },
    { ...citation, url: "https://example.test/jobs" }) });
  assert.equal(result.partial, true);
  assert.deepEqual(result.hits, [{ url, title: citation.title }]);
  assert.equal(mergeHits(result.hits, result.hits).length, 1);
});

test("only canonical job URLs pass, and expired licensed feeds cannot verify matches", () => {
  for (const link of ["http://job-boards.greenhouse.io/a/jobs/1", url+"/apply", url+"/../../jobs/123",
    "https://job-boards.greenhouse.io.evil.test/a/jobs/1", "https://name@boards.greenhouse.io/a/jobs/1",
    "https://jobs.lever.co/foo", "https://jobs.lever.co/a/%2e", "https://127.0.0.1/a/jobs/1"]) {
    assert.equal(postingUrl(link), undefined);
  }
  assert.equal(postingUrl("https://boards.greenhouse.io/newcompany/jobs/12345/#tag"), url);
  const lever = "https://jobs.lever.co/company/12345678-1234-1234-1234-123456789abc";
  assert.equal(postingUrl(lever), lever);
  assert.deepEqual(liveLicenses([{ id: "ok" }, { id: "old", until: "2000-01-01" }]), ["ok"]);
});

test("search uses approved public criteria exclusively and accepts a new employer outside the catalog", async () => {
  const criteria = { titles: ["React developer"], requirements: [], locations: ["Philippines"], modes: ["remote"],
    engagement: "contract", exclusions: ["intern"] };
  const result = await searchWeb({ search: async (_, instructions, input) => {
    assert.deepEqual(input, criteria);
    assert.match(instructions, /web search/);
    return { text: "result", items: items(citation) };
  } }, "owner", { ...criteria, evidence: ["My private work history"], rule: { name: "Private name" } });
  assert.equal(result.hits[0].url, url);
  assert.equal(result.hits[0].application, undefined);
});

import { dbOptions, jobFixture } from "./fixtures/job-search.mjs";
import { reconcileHits } from "../dist/modules/job-ai/web-search.js";
import { searchOptions } from "../dist/modules/job-ai/options.js";

test("a cited opening links only to a verified current match from the selected rule and CV", dbOptions, async context => {
  const { add, transaction, admin, cv } = await jobFixture(context);
  const options = await transaction(db => searchOptions(db, false));
  const run = { rule: options.rules[0], cv };
  assert.deepEqual(options.evidence, ["My CV lists React", "My CV lists PHP"]);
  const { id, source } = await add("Web Developer",url);
  const check = (licenses = [{id:"licensed_test"}]) => transaction(async db => (await reconcileHits(db,run,[citation],licenses))[0].application);
  assert.equal(await check(), id);
  assert.equal(await check([]), undefined);
  await admin.query("update app.listing_sources set availability='closed' where id=$1",[source]);
  assert.equal(await check(), undefined);
  assert.equal((await admin.query("select count(*) from app.jobs")).rows[0].count, "0");
});
