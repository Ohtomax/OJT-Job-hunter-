import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { browserOptions, fixtureProfile, startBrowserFixture } from "./browser-fixture.mjs";

test("the candidate uploads an OJT document and approves the replacement shown in the latest draft", browserOptions, async context => {
  const id = randomUUID(), source = randomUUID(), cv = randomUUID(), old = randomUUID();
  const createdAt = "2026-12-07T07:00:00Z";
  const requirement = { id: "endorsement_letter", category: "endorsement_letter", label: "Endorsement Letter",
    source_quote: "Attach your endorsement letter." };
  const oldDoc = { id: old, category: "endorsement_letter", purpose: "submission", filename: "old-endorsement.pdf",
    application_id: null, created_at: createdAt, size_bytes: 1024, status: "ready", media_type: "application/pdf" };
  const formRef = document => ({ file_id: document.id, kind: "ojt_document", filename: document.filename });
  const cvRef = { file_id: cv, kind: "cv", filename: "cv.pdf" };
  let row = { id, version: 1, company: "Fixture Labs", role: "Intern", method: "direct_email", match_score: 90,
    workflow_state: "needs_review", status: "prospect", review_flags: [] };
  let draft = { id: randomUUID(), revision: 1, selected_source_id: source, cv_version_id: cv, recipient: "hiring@example.test",
    subject: "Intern application", body: "Dear hiring team", answers: [], evidence: [], files: [cvRef, formRef(oldDoc)],
    document_requirements: [requirement], document_review_required: true, document_selections: [
      { document_id: old, requirement_id: requirement.id, selected_by: "ai", selection_reason: "One eligible file matches the posting requirement" },
    ] };
  let uploaded, statusReads = 0, fileReads = 0, approval;
  const signedFile = "https://storage.example.test/synthetic-endorsement.pdf";
  const { page, signIn } = await startBrowserFixture(context, ({ request, path, url, user, reply }) => {
    if (!user) return reply({}, 401);
    if (path === "/profile") return reply(fixtureProfile(user));
    if (path === "/cvs") return reply({ items: [], next_cursor: null });
    if (path === "/documents" && request.method() === "POST") {
      const body = request.postDataBuffer().toString();
      assert.match(body, /name="category"\r\n\r\nendorsement_letter/);
      assert.match(body, /name="purpose"\r\n\r\nsubmission/);
      const docId = /name="document_id"\r\n\r\n([a-f0-9-]{36})/.exec(body)[1];
      uploaded = { ...oldDoc, id: docId, filename: "signed-endorsement.pdf", status: "uploaded" };
      return reply(uploaded, 202);
    }
    if (path === "/documents") {
      const status = url.searchParams.get("status");
      const documents = [uploaded, oldDoc].filter(document => document && (!status || document.status === status));
      return reply({ items: documents, next_cursor: null });
    }
    if (uploaded && path === `/documents/${uploaded.id}`) {
      statusReads++;
      uploaded = { ...uploaded, status: statusReads === 1 ? "checking" : "ready" };
      return reply(uploaded);
    }
    if (uploaded && path === `/documents/${uploaded.id}/file`) {
      fileReads++;
      return reply({ url: signedFile, expires_at: new Date(Date.now() + 60_000).toISOString() });
    }
    if (path === "/applications") return reply({ items: row.workflow_state === "needs_review" ? [row] : [], next_cursor: null });
    if (path === `/applications/${id}`) return reply({ application: row, draft, sources: [{ id: source, title: "Intern",
      platform: "linkedin", method: "direct_email" }], prior_applications: [] });
    if (path === `/applications/${id}/draft`) {
      const change = request.postDataJSON();
      assert.deepEqual(change, { expected_version: row.version, documents: [{ document_id: uploaded.id, requirement_id: requirement.id }] });
      row = { ...row, version: row.version + 1 };
      draft = { ...draft, id: randomUUID(), revision: draft.revision + 1, files: [cvRef, formRef(uploaded)],
        document_selections: [{ ...change.documents[0], selected_by: "candidate", selection_reason: "Selected by the candidate" }] };
      return reply({ application: row, draft });
    }
    if (path === `/applications/${id}/approve`) {
      approval = request.postDataJSON();
      if (approval.expected_version !== row.version) return reply({ error: {
        code: "version_conflict", message: "This application changed. Refresh and try again.",
      } }, 409);
      row = { ...row, workflow_state: "queued", version: row.version + 1 };
      return reply(row, 202);
    }
    return reply({}, 404);
  });

  await page.route(signedFile, route => route.fulfill({ contentType: "application/pdf", body: "%PDF-1.7 fixture",
    headers: { "Content-Disposition": 'attachment; filename="signed-endorsement.pdf"' } }));
  await signIn();
  await page.getByRole("link", { name: "OJT Documents" }).click();
  await page.getByRole("heading", { name: "OJT Documents" }).waitFor();
  await page.getByLabel("Form category").selectOption("endorsement_letter");
  await page.getByLabel("Document purpose").selectOption("submission");
  await page.getByLabel("OJT file").setInputFiles({ name: "signed-endorsement.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF fixture") });
  await page.getByRole("button", { name: "Upload document" }).click();
  await page.getByText(/signed-endorsement\.pdf · Checking file/).waitFor();
  const download = page.getByRole("button", { name: "Download signed-endorsement.pdf" });
  await download.waitFor();
  const downloaded = page.waitForEvent("download");
  await download.click();
  assert.equal((await downloaded).suggestedFilename(), "signed-endorsement.pdf");
  assert.equal(fileReads, 1);

  await page.getByRole("link", { name: "Approval", exact: true }).click();
  await page.getByRole("button", { name: /Fixture Labs/ }).click();
  await page.getByText("Attach your endorsement letter.").waitFor();
  await page.getByText(/AI suggestion/).waitFor();
  const select = page.getByLabel("File for Endorsement Letter");
  assert.equal(await select.inputValue(), old);
  const approve = page.getByRole("button", { name: "Approve and queue" });
  await select.selectOption("");
  assert.equal(await approve.isDisabled(), true);
  await page.getByText("Required before approval.", { exact: true }).waitFor();
  await select.selectOption(uploaded.id);
  assert.equal(await approve.isDisabled(), true);
  await page.getByRole("button", { name: "Save draft revision" }).click();
  await page.getByText("Draft revision 2").waitFor();
  await page.getByRole("button", { name: "Download signed-endorsement.pdf" }).waitFor();
  row = { ...row, version: row.version + 1 };
  await approve.click();
  await page.getByText("This application changed. Refresh and try again.").waitFor();
  assert.equal(await approve.isDisabled(), true);
  await page.getByRole("button", { name: "Load latest draft" }).click();
  await page.getByRole("button", { name: "Load latest draft" }).waitFor({ state: "hidden" });
  await page.setViewportSize({ width: 390, height: 844 });
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
  await approve.click();
  await page.getByText(/Approved and queued/).waitFor();
  assert.deepEqual(approval, { expected_version: 3, draft_id: draft.id });
});
