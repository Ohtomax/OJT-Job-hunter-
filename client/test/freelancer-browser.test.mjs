import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("Freelancer recommendations, proposal editing and bid tracking require user actions", browserOptions, async context => {
  const id = "20650000-0000-4000-a000-000000000001";
  const item = {
    id, title: "Build a Business Website", version: 1, module: "freelancer", decision: "matched", state: "new",
    availability: "unknown", contact_instruction: "proposal", budget: { currency: "INR", basis: "hourly", min: "750", max: "1250" },
    link: "https://freelancer.example.test/projects/web-design/build-business-website-40865906",
    excerpt: "Build a responsive site with product pages.", match_reasons: ["The request names a feature or deliverable."],
    draft: { text: "What pages are needed first?", origin: "generated", needs_review: false },
  };
  let edits = 0;
  const { page } = await startBrowserFixture(context, ({ request, path, reply }) => {
    if (path === "/leads") return reply({ items: [item], next_cursor: null });
    if (path === `/leads/${id}`) {
      if (request.method() === "PATCH") {
        const input = request.postDataJSON();
        assert.equal(input.expected_version, item.version);
        edits += 1;
        item.version += 1;
        if (input.draft_text) item.draft = { text: input.draft_text, origin: "user", needs_review: false };
        if (input.state) {
          item.state = input.state;
          item.action_at ??= "2026-12-15T06:00:00Z";
        }
        if (input.follow_up_at) item.follow_up_at = input.follow_up_at;
      }
      return reply(item);
    }
    return reply({ error: { message: "Unexpected request" } }, 404);
  }, undefined, { local: true });

  await page.goto("/freelancer");
  await page.getByRole("link", { name: "Build a Business Website" }).press("Enter");
  const original = page.getByRole("link", { name: "Open original project" });
  assert.equal(await original.getAttribute("href"), item.link);
  assert.equal(edits, 0);
  await page.getByRole("link", { name: "Bid Proposals" }).press("Enter");
  await page.getByRole("link", { name: "Build a Business Website" }).press("Enter");
  await page.getByLabel("Bid proposal", { exact: true }).fill("Would catalog pages come before the booking feature?");
  await page.getByRole("button", { name: "Save draft" }).press("Enter");
  await page.getByText("Lead updated.", { exact: true }).waitFor();
  assert.equal(item.draft.origin, "user");
  assert.equal(item.state, "new");
  await page.getByRole("button", { name: "Record a bid I submitted" }).press("Enter");
  await page.getByRole("button", { name: "Record reply" }).waitFor();
  assert.equal(item.state, "bid_submitted");
  await page.getByRole("link", { name: "Bidding Tracker" }).press("Enter");
  await page.getByRole("link", { name: "Build a Business Website" }).press("Enter");
  await page.getByLabel("Follow-up date and time on this device").fill("2026-12-20T10:00");
  await page.getByRole("button", { name: "Set reminder" }).press("Enter");
  await page.getByRole("button", { name: "Clear reminder" }).waitFor();
  await page.getByRole("button", { name: "Record won" }).press("Enter");
  await page.getByText("Won · Availability unverified", { exact: true }).waitFor();
  assert.equal(item.state, "won");
});
