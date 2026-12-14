import assert from "node:assert/strict";
import { test } from "node:test";
import { defaultLeadFilters } from "@ojt-job-hunter/server/lead-input";
import { assessLead, draftLead } from "../dist/handlers/lead-matching.js";

const base = {
  module: "facebook", title: "Clinic website", excerpt: "LF gagawa ng booking website para sa clinic. PM portfolio.",
  skills: ["TypeScript"], contact_instruction: "private_reply", availability: "open", expires_at: null,
  posted_at: "2026-12-14T01:00:00Z", budget_currency: "PHP", budget_basis: "fixed", budget_min: "15000", budget_max: "25000",
};
const now = new Date("2026-12-15T02:00:00Z");

test("intention and source evidence distinguish buyer requests, advertisements and uncertain scope", () => {
  const result = assessLead(base, defaultLeadFilters, now);
  assert.equal(result.decision, "matched");
  assert.equal(result.priority, 3);
  assert.equal(assessLead({ ...base, excerpt: "Gumagawa ako ng affordable websites. PM for rates." }, defaultLeadFilters, now).decision, "excluded");
  assert.equal(assessLead({ ...base, title: "Recommendation", excerpt: "May marerecommend ba kayong developer?" }, defaultLeadFilters, now).decision, "review");
  assert.equal(assessLead({ ...base, excerpt: "Hiring a full-time designer. Send your résumé." }, defaultLeadFilters, now).decision, "excluded");
});

test("budget, age, skills and contact limits rely on explicit values", () => {
  const criteria = { ...defaultLeadFilters, budgets: [{ currency: "PHP", basis: "fixed", min: "25000" }], skills: ["TypeScript"] };
  assert.equal(assessLead(base, criteria, now).decision, "matched");
  assert.equal(assessLead(base, { ...criteria, budgets: [{ currency: "PHP", basis: "hourly", min: "25000" }] }, now).decision, "excluded");
  assert.equal(assessLead(base, { ...criteria, max_age_days: 1 }, now).decision, "excluded");
  assert.equal(assessLead({ ...base, contact_instruction: "blocked" }, criteria, now).decision, "review");
  assert.equal(assessLead({ ...base, posted_at: null }, { ...criteria, max_age_days: 10 }, now).decision, "excluded");
});

test("drafting falls back after a model failure and ignores invented details", async () => {
  const choice = assessLead(base, defaultLeadFilters, now);
  const template = await draftLead(base, choice);
  assert.match(template, /booking/i);
  assert.equal(await draftLead(base, choice, async () => { throw new Error("Fixture failure"); }), template);
  assert.equal(await draftLead(base, choice, async () => "I have 15 years of experience."), template);
  assert.equal(await draftLead(base, { ...choice, decision: "review" }), null);
});
