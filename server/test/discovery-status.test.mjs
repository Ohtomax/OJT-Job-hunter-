import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceProjection } from "../dist/modules/discovery/discovery-repository.js";

const baseline = {
  module: "jobs", adapter_id: "linkedin_web_ph", platform: "linkedin", method: "browser",
  enabled: true, rules_enabled: true, current_success: false, version: "2", next_check_at: null,
  last_delivery_at: null, last_listing_at: null, last_success_at: null, suspended_reason: null,
  simulated: false, status: null, reason: null, empty_result: false,
};
const project = (changes, hold = false) => sourceProjection({ ...baseline, ...changes }, hold);

test("safe source states distinguish scheduling, transport and verified board evidence", () => {
  assert.equal(project({}).operating_state, "scheduled");
  for (const [change, state] of [
    [{ enabled: false }, "disabled"], [{ discovery_paused: true }, "paused"], [{ rules_enabled: false }, "paused"],
    [{ status: "running" }, "running"], [{ status: "deferred" }, "backoff"], [{ status: "partial" }, "partial"],
    [{ status: "completed", current_success: true, empty_result: true }, "empty"],
    [{ next_check_at: new Date(Date.now() - 240000) }, "stale"],
  ]) {
    const row = project(change);
    assert.equal(row.operating_state, state);
    assert.equal(row.coverage, "unverified");
  }
  assert.equal(project({ status: "completed", verified_listing: true, last_listing_at: new Date() }).coverage, "verified");
  assert.equal(project({}, true).operating_state, "blocked");
});

test("a durable block remains visible without retained run history", () => {
  const blocked = project({ suspended_reason: "provider_authorization_required", next_check_at: new Date() });
  assert.equal(blocked.health, "blocked");
  assert.equal(blocked.reason, "provider_authorization_required");
  assert.equal(blocked.next_check_at, null);
  assert.match(blocked.recovery_action, /permission/);
});

test("email handoff checks are independent of first delivery, listing verification and stale intake", () => {
  const mail = { method: "alert", adapter_id: "linkedin_mail_ph", handoff_checked_at: new Date() };
  assert.equal(project(mail).operating_state, "waiting");
  const event = project({ ...mail, status: "completed", current_success: true, last_delivery_at: new Date() });
  assert.equal(event.operating_state, "receiving");
  assert.equal(event.coverage, "unverified");
  assert.equal(event.next_check_at, null);
  assert.equal(project({ ...mail, handoff_reason: "handoff_unavailable" }).operating_state, "stale");
  assert.equal(project({ ...mail, handoff_checked_at: new Date(0) }).operating_state, "stale");
  assert.equal(project({ ...mail, status: "partial", last_listing_at: new Date() }).coverage, "limited");
});
