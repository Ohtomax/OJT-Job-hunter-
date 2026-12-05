import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("the drawer shows immutable sent evidence, pages replies, and returns focus after checklist edits", browserOptions, async context => {
  const id = randomUUID(), cv = randomUUID(), tor = randomUUID();
  const due = "2026-12-05T10:00:00Z", lastSync = "2026-12-05T05:00:00Z";
  let row = { id, version: 4, company: "Audit Labs", role: "Developer Intern", platforms: ["linkedin"], method: "direct_email",
    workflow_state: "sent", status: "interview_invite", status_override: null, match_score: 90, applied_at: "2026-12-01T10:00:00Z",
    follow_up_due_at: due, due: "today", created_at: "2026-12-01T05:00:00Z" };
  const snapshot = { to: "recruiter@example.test", from: "candidate@example.test", subject: "Original application subject",
    body: "Original body\nThank you for your consideration.", cover_letter: "Original cover letter", sent_at: row.applied_at,
    files: [{ kind: "cv", file_id: cv, filename: "original-cv.pdf" }] };
  const first = { gmail_message_id: "mail-1", direction: "inbound", from: snapshot.to, to: [snapshot.from], subject: "First reply",
    body: "Please send your TOR. <b>Literal markup</b>", body_state: "complete", received_at: "2026-12-02T00:00:00Z", attachments: [] };
  const second = { ...first, gmail_message_id: "mail-2", subject: "Second reply", body: null, body_state: "unavailable",
    received_at: "2026-12-03T00:00:00Z", attachments: [{ filename: "instructions.pdf", media_type: "application/pdf", size_bytes: 128 }] };
  let action = { id: tor, version: 1, kind: "document", text: "TOR", source_message_id: first.gmail_message_id, source_quote: "Please send your TOR.",
    due_text: "by Friday", due_at: due, done: false };
  const edits = [], cursors = [];
  const fileUrl = "https://storage.example.test/synthetic-signed-file";
  const { page, signIn } = await startBrowserFixture(context, ({ path, request, url, reply, user }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply(fixtureProfile(user));
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/applications") return reply({ items: [row], next_cursor: null });
    if (path === `/applications/${id}`) {
      const cursor = url.searchParams.get("message_cursor");
      cursors.push(cursor);
      return reply({ application: row, sent: snapshot, draft: { body: "Later draft must stay hidden", files: [] }, sources: [],
        messages: cursor ? [first, second] : [first], next_message_cursor: cursor ? null : "next-thread-page", action_items: [action],
        sync_status: "unavailable", last_sync_at: lastSync, prior_applications: [] });
    }
    if (path === `/applications/${id}/files/${cv}`) return reply({ url: fileUrl, expires_at: new Date(Date.now() + 300_000).toISOString() });
    if (path === `/applications/${id}/action-items/${tor}`) {
      const command = request.postDataJSON();
      edits.push(command);
      if (command.expected_version !== action.version) return reply({ error: {
        code: "version_conflict", message: "This application changed. Refresh and try again." } }, 409);
      action = { ...action, version: action.version + 1, done: command.done };
      row = { ...row, follow_up_due_at: action.done ? null : due, due: action.done ? "none" : "today" };
      return reply(action);
    }
    return reply({}, 404);
  });
  await page.context().route(fileUrl, route => route.fulfill({ headers: { "Content-Type": "application/pdf",
    "Content-Disposition": "attachment; filename=original-cv.pdf" }, body: "synthetic CV document" }));

  await signIn();
  await page.getByRole("link", { name: "Tracker", exact: true }).press("Enter");
  const trigger = page.getByRole("button", { name: /Open Audit Labs/ });
  await trigger.press("Enter");
  const drawer = page.getByRole("dialog", { name: "Audit Labs" });
  await drawer.getByText(snapshot.subject, { exact: true }).waitFor();
  await drawer.getByText("Original cover letter", { exact: true }).waitFor();
  await drawer.getByText(`CV version ${cv}`, { exact: true }).waitFor();
  await drawer.getByText("Original body Thank you for your consideration.", { exact: true }).waitFor();
  assert.equal(await drawer.getByText("Later draft must stay hidden", { exact: true }).count(), 0);
  await drawer.getByText("Gmail sync unavailable.", { exact: false }).waitFor();
  assert.equal(await drawer.locator(`time[datetime="${lastSync}"]`).count(), 1);
  const download = page.waitForEvent("download");
  await drawer.getByRole("button", { name: "Download original-cv.pdf" }).press("Enter");
  const file = await download;
  assert.equal(file.suggestedFilename(), "original-cv.pdf");
  assert.equal(await file.failure(), null);

  await drawer.getByRole("button", { name: "Load more messages" }).press("Enter");
  await drawer.getByText("Message content is unavailable.", { exact: true }).waitFor();
  assert.deepEqual(await drawer.locator(".timeline-header strong").allTextContents(), ["Received · First reply", "Received · Second reply"]);
  assert.equal(cursors[1], "next-thread-page");
  assert.equal(await drawer.locator(".timeline .mail-text").first().textContent(), first.body);
  assert.equal(await drawer.locator(".timeline .mail-text b").count(), 0);
  await drawer.getByRole("link", { name: "View source message" }).press("Enter");
  assert.ok((await page.locator(":focus").textContent()).includes("First reply"));

  action = { ...action, version: 2 };
  await drawer.getByRole("button", { name: "Mark complete" }).press("Enter");
  await drawer.getByText("This application changed. Refresh and try again.", { exact: true }).waitFor();
  await drawer.getByRole("button", { name: "Reload latest actions" }).press("Enter");
  await drawer.getByRole("button", { name: "Mark complete" }).press("Enter");
  await drawer.getByText("Required document · Complete", { exact: true }).waitFor();
  await drawer.getByRole("button", { name: "Reopen TOR", exact: true }).press("Enter");
  await drawer.getByRole("button", { name: "Mark complete" }).waitFor();
  assert.deepEqual(edits, [{ expected_version: 1, done: true }, { expected_version: 2, done: true }, { expected_version: 3, done: false }]);

  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Open Audit Labs · Developer Intern");
});
