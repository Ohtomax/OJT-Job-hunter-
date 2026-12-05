import assert from "node:assert/strict";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("rule editor defaults to review, confirms Auto-Send and recovers from server conflicts", browserOptions, async context => {
  let stored;
  const mutations = [];
  const { page, signIn } = await startBrowserFixture(context, async ({ request, path, user, reply }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply({ ...fixtureProfile(user), daily_email_cap: 3 });
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/rules" && request.method() === "GET") return reply({ items: stored ? [stored] : [], next_cursor: null });
    if (path === "/rules" && request.method() === "POST") {
      const { rule_id, ...body } = request.postDataJSON();
      mutations.push(body);
      stored = { ...body, id: rule_id, version: 1, created_at: "2026-12-05T00:00Z" };
      return reply(stored, 201);
    }
    if (stored && path === `/rules/${stored.id}` && request.method() === "PATCH") {
      const { expected_version, ...body } = request.postDataJSON();
      mutations.push(body);
      if (expected_version !== stored.version) return reply({ error: { code: "version_conflict", message: "This rule changed. Refresh and try again." } }, 409);
      if (body.excluded_keywords.includes("long phrase")) return reply({ error: { code: "invalid_rule", message: "Check rule fields.",
        fields: { "excluded_keywords.0": ["This excluded phrase is invalid."] } } }, 422);
      stored = { ...stored, ...body, version: stored.version + 1 };
      return reply(stored);
    }
    return reply({}, 404);
  });
  await signIn();
  await page.getByRole("link", { name: "Rules", exact: true }).click();
  await page.getByText("Profile daily email cap 3.", { exact: false }).waitFor();
  assert.equal(await page.getByRole("radio", { name: "Approval Queue" }).isChecked(), true);
  assert.equal(await page.getByLabel("Rule daily email cap").inputValue(), "5");
  await page.getByLabel("Rule name").fill("Software roles");
  await page.getByLabel("Target role titles").fill("Software Engineer Intern\nFull-Stack Developer");
  await page.getByLabel("Remote", { exact: true }).check();
  await page.getByRole("button", { name: "Create rule" }).click();
  await page.getByText("Rule saved.", { exact: true }).waitFor();
  assert.deepEqual(mutations[0].target_titles, ["Software Engineer Intern", "Full-Stack Developer"]);
  assert.equal(mutations[0].mode, "approval_queue");
  assert.deepEqual(mutations[0].work_modes, ["remote"]);

  await page.getByRole("radio", { name: "Auto-Send" }).check();
  assert.equal(await page.getByRole("button", { name: "Save rule" }).isDisabled(), true);
  await page.getByRole("checkbox", { name: "Allow this rule to send eligible applications automatically" }).check();
  await page.getByLabel("Excluded keywords").fill("long phrase");
  await page.getByRole("button", { name: "Save rule" }).click();
  await page.getByText("This excluded phrase is invalid.", { exact: true }).waitFor();
  assert.equal(await page.locator("label").filter({ hasText: "Excluded keywords" }).getByRole("alert").count(), 1);
  assert.equal(stored.mode, "approval_queue");
  await page.getByLabel("Excluded keywords").fill("");
  stored = { ...stored, name: "Changed in another tab", version: 2 };
  await page.getByRole("button", { name: "Save rule" }).click();
  await page.getByText("This rule changed. Refresh and try again.", { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Save rule" }).isDisabled(), true);
  await page.getByRole("button", { name: "Load latest rule" }).click();
  await page.getByRole("button", { name: "Edit rule Changed in another tab" }).waitFor();
  assert.equal(await page.getByLabel("Rule name").inputValue(), "Changed in another tab");
  await page.getByLabel("Rule daily email cap").fill("0");
  await page.getByText("Sending is paused by a cap.", { exact: false }).waitFor();
  await page.getByRole("radio", { name: "Auto-Send" }).check();
  await page.getByRole("checkbox", { name: "Allow this rule to send eligible applications automatically" }).check();
  await page.getByRole("button", { name: "Save rule" }).click();
  await page.getByText("Rule saved.", { exact: true }).waitFor();
  assert.equal(stored.daily_email_cap, 0);
  assert.equal(stored.mode, "auto_send");
});
