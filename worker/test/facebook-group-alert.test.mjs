import assert from "node:assert/strict";
import { test } from "node:test";
import { alertSources } from "../dist/adapters/alert-catalog.js";
import { inspectFacebookGroupPreview } from "../dist/adapters/facebook-group-alert.js";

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
