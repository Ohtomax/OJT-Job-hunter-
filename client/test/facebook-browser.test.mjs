import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, startBrowserFixture } from "./browser-fixture.mjs";

test("the Facebook workspace reviews a public draft and keeps contact and suppression local", browserOptions, async context => {
  const id = "20670000-0000-4000-a000-000000000001";
  const fixture = {
    id, version: 1, title: "Clinic booking website", module: "facebook", decision: "matched", state: "new",
    availability: "unknown", contact_instruction: "public_reply", link: "https://facebook.example.test/groups/10001/posts/21",
    excerpt: "LF gagawa ng clinic booking website. Comment lang.",
    draft: { text: "Which booking features are needed first?", origin: "generated", needs_review: false },
  };
  let lead = fixture;
  const { page } = await startBrowserFixture(context, ({ request, path, url, reply }) => {
    if (path === "/leads") {
      assert.equal(url.searchParams.get("module"), "facebook");
      return reply({ items: [lead], next_cursor: null });
    }
    if (path === `/leads/${id}`) {
      if (request.method() === "PATCH") {
        const input = request.postDataJSON();
        assert.equal(input.expected_version, lead.version);
        if (input.state === "contacted") lead = { ...lead, state: "contacted", action_at: "2026-12-15T01:00:00Z", version: 2 };
        if (input.state === "do_not_contact") lead = { id, module: "facebook", state: "do_not_contact", version: 3 };
      }
      return reply(lead);
    }
    return reply({ error: { message: "Unexpected request" } }, 404);
  }, undefined, { local: true });
  await page.goto("/facebook?view=drafts");
  await page.getByRole("link", { name: "Clinic booking website" }).press("Enter");
  await page.getByLabel("Public comment draft", { exact: true }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Open original post" }).getAttribute("href"), fixture.link);
  await page.getByRole("button", { name: "Record contact I made" }).press("Enter");
  await page.getByRole("button", { name: "Record reply" }).waitFor();
  await page.getByRole("link", { name: "Client Tracker" }).press("Enter");
  await page.getByRole("link", { name: "Clinic booking website" }).press("Enter");
  page.once("dialog", dialog => dialog.accept());
  await page.getByRole("button", { name: "Do not contact" }).press("Enter");
  await page.getByRole("heading", { name: "Suppressed lead" }).waitFor();
  assert.equal(await page.getByRole("link", { name: "Open original post" }).count(), 0);
  assert.equal(await page.getByLabel("Public comment draft", { exact: true }).count(), 0);
});
