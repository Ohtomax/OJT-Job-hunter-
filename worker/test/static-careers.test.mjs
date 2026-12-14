import assert from "node:assert/strict";
import { test } from "node:test";
import { createStaticCareersAdapter, extractCareerListings } from "../dist/adapters/static-careers.js";

const policy = { id: "lever_html", platform: "lever", name: "Test company", method: "html", requests_per_minute: 2,
  targets: [{ origin: "https://jobs.lever.co", path: "/example" }],
  links: [{ origin: "https://jobs.lever.co", path_prefix: "/example" }] };
const filters = { titles: [], locations: [], workModes: [], requiredKeywords: [], excludedKeywords: [] };
const page = (items) => `<div class="postings-wrapper">${items}</div>`;
const row = (id, href = `https://jobs.lever.co/example/${id}`) => `<div class="posting">
    <a class="posting-title" href="${href}"><h5>Software Intern ${id}</h5></a>
    <span class="posting-category location">Manila</span>
    <div class="posting-description">Required skills: TypeScript<img src="https://example.test/track"></div>
    <script>throw new Error("do not run")</script></div>`;

test("Cheerio extracts approved listings offline and treats changed markup as a structural failure", () => {
  const items = extractCareerListings(policy, page(row("one") + row("bad", "https://elsewhere.test/example/post")));
  assert.equal(items[0].listing_id, "one");
  assert.equal(items[0].location, "Manila");
  assert.equal(items[0].description, "Required skills: TypeScript");
  assert.equal(items[1], null);
  assert.deepEqual(extractCareerListings(policy, page('<div class="no-openings">No open positions</div>')), []);
  assert.throws(() => extractCareerListings(policy, page("<p>New markup</p>")), error => error.code === "invalid_feed");
});

test("static pages are bounded and use an exact catalog path", async () => {
  const html = page(Array.from({ length: 101 }, (_, index) => row(index)).join(""));
  const adapter = createStaticCareersAdapter(policy, async (_targets, url) => {
    assert.equal(url.href, "https://jobs.lever.co/example");
    return html;
  });
  const first = await adapter.fetchPage(filters, null);
  assert.equal(first.listings.length, 100);
  assert.equal((await adapter.fetchPage(filters, first.nextCursor)).listings.length, 1);
});
