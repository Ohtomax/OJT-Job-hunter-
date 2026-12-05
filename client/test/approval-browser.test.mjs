import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("the approval queue reviews the exact draft and binds different-vacancy confirmation to its latest revision", browserOptions, async context => {
  const id = randomUUID(), sourceId = randomUUID(), cvId = randomUUID(), closeId = randomUUID();
  let app = { id, version: 1, company: "Fixture Labs", role: "Platform Intern", match_score: 91, method: "direct_email",
    workflow_state: "needs_review", review_flags: ["distinct_vacancy_review"], status: "prospect" };
  let closeApp = { ...app, id: closeId, company: "Second Labs", review_flags: [] };
  let draft = { id: randomUUID(), revision: 1, selected_source_id: sourceId, cv_version_id: cvId, recipient: "recruiter@example.test",
    subject: "Platform Intern Application", body: "Dear hiring team", cover_letter: "I built a scheduling dashboard.", answers: [], evidence: [],
    files: [{ kind: "cv", filename: "original-cv.pdf", file_id: cvId }] };
  const source = { id: sourceId, title: app.role, platform: "linkedin", method: "direct_email", listing_url: "https://board.example.test/role",
    recruiter_email: draft.recipient, subject_instruction: null };
  const approvals = [];
  const { page, signIn } = await startBrowserFixture(context, ({ request, path, url, user, reply }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply(fixtureProfile(user));
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/applications") return reply({ items: [app, closeApp].filter(row => row.workflow_state === url.searchParams.get("workflow_state")), next_cursor: null });
    if (path === `/applications/${id}` || path === `/applications/${closeId}`) return reply({ application: path.endsWith(closeId) ? closeApp : app,
      draft, sources: [source], prior_applications: path.endsWith(closeId) ? [] : [{ id: randomUUID(), company: "Fixture Labs", role: "Prior Intern",
        applied_at: "2026-12-01T12:00Z" }] });
    if (path === `/applications/${id}/draft`) {
      const body = request.postDataJSON();
      if (body.expected_version !== app.version) return reply({}, 409);
      app = { ...app, version: app.version + 1 };
      draft = { ...draft, id: randomUUID(), revision: draft.revision + 1, body: body.body };
      return reply({ application: app, draft });
    }
    if (path === `/applications/${id}/approve`) {
      const body = request.postDataJSON();
      approvals.push(body);
      if (body.expected_version !== app.version || body.draft_id !== draft.id) return reply({ error: {
        code: "version_conflict", message: "This application changed. Refresh and try again." } }, 409);
      if (!body.confirm_distinct_vacancy) return reply({}, 422);
      app = { ...app, workflow_state: "queued", version: app.version + 1 };
      return reply(app, 202);
    }
    if (path === `/applications/${closeId}/close`) {
      if (request.postDataJSON().expected_version !== closeApp.version) return reply({}, 409);
      closeApp = { ...closeApp, workflow_state: "closed", version: closeApp.version + 1 };
      return reply(closeApp);
    }
    return reply({}, 404);
  });
  await signIn();
  await page.getByRole("link", { name: "Approval", exact: true }).click();
  await page.getByRole("button", { name: /Fixture Labs/ }).click();
  await page.getByText("Draft revision 1").waitFor();
  assert.equal(await page.getByText("recruiter@example.test", { exact: true }).count(), 1);
  assert.equal(await page.getByLabel("Subject", { exact: true }).inputValue(), draft.subject);
  assert.equal(await page.getByLabel("Cover letter", { exact: true }).inputValue(), draft.cover_letter);
  assert.equal(await page.getByRole("button", { name: "Download original-cv.pdf" }).count(), 1);
  await page.getByText(/Prior Intern/).waitFor();

  const confirm = page.getByRole("checkbox", { name: "I confirm this draft is for a different vacancy" });
  const approve = page.getByRole("button", { name: "Approve and queue" });
  assert.equal(await approve.isDisabled(), true);
  await confirm.check();
  await page.getByLabel("Email body").fill("Thank you for your consideration.");
  assert.equal(await approve.isDisabled(), true);
  await page.getByRole("button", { name: "Save draft revision" }).click();
  await page.getByText("Draft revision 2").waitFor();
  assert.equal(await confirm.isChecked(), false);
  await confirm.check();
  app = { ...app, version: app.version + 1 };
  draft = { ...draft, id: randomUUID(), revision: 3, body: "Latest from another tab" };
  await approve.click();
  await page.getByText("This application changed. Refresh and try again.", { exact: true }).waitFor();
  assert.equal(await approve.isDisabled(), true);
  await page.getByRole("button", { name: "Load latest draft" }).click();
  await page.getByText("Draft revision 3").waitFor();
  assert.equal(await page.getByLabel("Email body").inputValue(), "Latest from another tab");
  assert.equal(await confirm.isChecked(), false);
  await confirm.check();
  await approve.click();
  await page.getByText("Approved and queued.", { exact: false }).waitFor();
  assert.equal(approvals.length, 2);
  assert.deepEqual(approvals[1], { expected_version: 3, draft_id: draft.id, confirm_distinct_vacancy: true });
  assert.equal(app.workflow_state, "queued");

  await page.getByRole("button", { name: /Second Labs/ }).click();
  await page.getByRole("button", { name: "Close application" }).click();
  assert.equal(closeApp.workflow_state, "needs_review");
  await page.getByRole("button", { name: "Confirm close" }).click();
  await page.getByText("Application closed.", { exact: true }).waitFor();
  assert.equal(closeApp.workflow_state, "closed");
});
