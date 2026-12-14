import assert from "node:assert/strict";
import { test } from "node:test";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { inspectFacebookGroupPreview, parseFacebookGroupAlert } from "../dist/adapters/facebook-group-alert.js";
import { assessLead, draftLead } from "../dist/handlers/lead-matching.js";
import { defaultLeadFilters } from "@ojt-job-hunter/server/lead-input";

const { policy } = alertSources().find(source => source.policy.module === "facebook");
const envelope = (content, format = "text") => ({ content, format, received_at: "2026-12-15T03:00:00Z" });
const path = "https://facebook.example.test/groups/10001/posts/21";

test("group coverage distinguishes generic, usable and foreign-group notification previews", () => {
  assert.equal(policy.simulated, true);
  assert.equal(inspectFacebookGroupPreview(policy, envelope("You have a new notification")).status, "incomplete");
  assert.equal(inspectFacebookGroupPreview(policy, envelope(`Link: ${path}\nPreview: Someone posted in your group.`)).status, "incomplete");
  const matched = inspectFacebookGroupPreview(policy, envelope(`Link: ${path}?tracking=1\nPreview: LF gagawa ng booking website.`));
  assert.equal(matched.status, "usable");
  assert.equal(matched.preview.link, path);
  assert.equal(matched.preview.postId, "21");
  assert.equal(inspectFacebookGroupPreview(policy, envelope(`Link: ${path.replace("10001", "10002")}\nPreview: Need a website for a dental clinic.`)).status, "rejected");
});

test("Taglish buyer evidence and contact instructions determine the appropriate draft", async () => {
  const taglish = parseFacebookGroupAlert(policy, envelope(
    `Link: ${path}\nPreview: LF gagawa ng booking website para sa clinic. Budget ₱15k–25k. PM portfolio.`,
  )).entries[0];
  assert.equal(taglish.budget_currency, "PHP");
  assert.equal(taglish.budget_min, "15000");
  assert.equal(taglish.budget_max, "25000");
  assert.equal(taglish.contact_instruction, "private_reply");
  assert.equal(assessLead({ ...taglish, module: "facebook" }, defaultLeadFilters).decision, "matched");
  const publicReply = parseFacebookGroupAlert(policy, envelope(
    `Link: ${path}\nPreview: Need a website redesign for our restaurant. No DM. Comment below.`,
  )).entries[0];
  assert.equal(publicReply.contact_instruction, "public_reply");
  const conflict = parseFacebookGroupAlert(policy, envelope(
    `Link: ${path}\nPreview: Need a website redesign. PM me. Comment only.`,
  )).entries[0];
  const lead = { ...conflict, module: "facebook" };
  const assessment = assessLead(lead, defaultLeadFilters);
  assert.equal(conflict.contact_instruction, "blocked");
  assert.equal(assessment.decision, "review");
  assert.equal(await draftLead(lead, assessment), null);
});
