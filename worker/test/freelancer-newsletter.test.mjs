import assert from "node:assert/strict";
import { test } from "node:test";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { parseFreelancerNewsletter } from "../dist/adapters/freelancer-newsletter.js";

const { policy } = alertSources().find(source => source.policy.module === "freelancer");
const card = (id, tail = "") => `Title: Build a Business Website
Description: Need a responsive business website with a homepage and product pages.
Link: https://freelancer.example.test/projects/web-design/build-business-website-${id}?track=sample
Skills: CSS, TypeScript
Status: Open
${tail}`;

test("a newsletter splits project cards and rejects contests, closed rows, unsafe links, and insufficient excerpts", () => {
  const content = [card(40865906), card(40865907), card(91, "Kind: Contest"), card(92, "Status: Closed"),
    card(93).replace("freelancer.example.test", "unknown.example.test"), "Title: Generic mention"].join("\n---\n");
  const result = parseFreelancerNewsletter(policy, { format: "text", content });
  assert.equal(result.entries.length, 2);
  assert.equal(result.rejected, 3);
  assert.equal(result.incomplete, 1);
  assert.equal(result.entries[0].link, "https://freelancer.example.test/projects/web-design/build-business-website-40865906");
  assert.deepEqual(result.entries[0].skills, ["CSS", "TypeScript"]);
  assert.equal(result.entries[0].identity_key, parseFreelancerNewsletter(policy, {
    format: "text", content: card(40865906).replace("build-business-website-", "changed-title-"),
  }).entries[0].identity_key);
});

test("HTML project cards extract only offline text and canonical project URLs", () => {
  const content = `<div data-project><a class="project-title" href="https://freelancer.example.test/projects/web-design/sample-20">Website</a>
    <div class="project-description">Build a website with a booking system.<img src="https://elsewhere.test/track"></div>
    <script>throw new Error("Untrusted")</script></div>`;
  const result = parseFreelancerNewsletter(policy, { format: "html", content });
  assert.equal(result.entries.length, 1);
  assert.equal(result.entries[0].excerpt, "Build a website with a booking system.");
  assert.equal(result.entries[0].availability, "unknown");
});
