import assert from "node:assert/strict";
import { test } from "node:test";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { parseJobAlert } from "../dist/adapters/job-alert.js";

test("LinkedIn cards distinguish actionable evidence from a sparse preview and ignore recruiter addresses", () => {
  const { policy } = alertSources().find(source => source.policy.platform === "linkedin");
  const link = "https://linkedin.example.test/jobs/view/101";
  const card = description => `<div data-linkedin-job><a class="job-title" href="${link}?tracking=ref">Web Intern</a>
    <span class="company-name">Fixture Employer</span><div class="job-description">${description}</div>
    <a class="apply-link" href="${link}/apply">Apply</a></div>`;
  const partial = parseJobAlert(policy, { format: "html", content: card("") });
  assert.equal(partial.observations.length, 0);
  assert.equal(partial.previews[0].link, link);
  const full = parseJobAlert(policy, { format: "html",
    content: card("") + card("Requirements: TypeScript and React. Email applications to person@example.test.") });
  assert.equal(full.previews.length, 0);
  assert.equal(full.duplicates, 1);
  assert.equal(full.observations[0].application_method, "external_portal");
  assert.equal(full.observations[0].recruiter_email, null);
});

test("JobStreet parsing retains attribution and separates generic and unapproved destinations", () => {
  const { policy } = alertSources().find(source => source.policy.platform === "jobstreet");
  const valid = "Title: Software Intern\nEmployer: Fixture Employer\nListing: https://jobstreet.example.test/job/211";
  assert.equal(parseJobAlert(policy, { format: "text", content: valid }).previews.length, 1);
  assert.equal(parseJobAlert(policy, { format: "text", content: "New jobs this week" }).skipped, 1);
  assert.equal(parseJobAlert(policy, { format: "text", content: valid.replace("jobstreet", "unapproved") }).rejected, 1);
});
