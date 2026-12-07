import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import { documentCategories } from "@ojt-job-hunter/domain";
import pg from "pg";
import { createApp } from "../../server/dist/http/app.js";
import { createCvOrphanSweep } from "@ojt-job-hunter/server/cv-orphan-sweep";
import { createDocumentCheckJob } from "../dist/handlers/document-check-job.js";

const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const docx = Buffer.from(
  "UEsDBBQAAAAIAGEAhV2Gg1+ArQAAAC4BAAARAAAAd29yZC9kb2N1bWVudC54bWyEkMEOgjAQRH+FcDaUePDQIB9gPGDwB0pZAWm7zXZN4e9NSYweTLi82cPMJDtVlD3qlwXH2WKNCzKe85HZSyGCHsGqUKAHt1jzQLKKQ4E0iIjUe0INIUxusEYcy/IkrJpcXldRdtivSX0CJXDdzpMxoRLpTqSNm+PXdl89tJomz4eswcADQXu77sYawido3u+/YJcxKT0DZZ6QkVcPf1Li84X4LlS/AQAA//8DAFBLAwQUAAAACABhAIVdxxwXPBAAAAAIAAAAEwAAAFtDb250ZW50X1R5cGVzXS54bWyyCaksSC3WtwMAAAD//wMAUEsBAhQAFAAAAAgAYQCFXYaDX4CtAAAALgEAABEAAAAAAAAAAAAAAAAAAAAAAHdvcmQvZG9jdW1lbnQueG1sUEsBAhQAFAAAAAgAYQCFXcccFzwQAAAACAAAABMAAAAAAAAAAAAAAAAA3AAAAFtDb250ZW50X1R5cGVzXS54bWxQSwUGAAAAAAIAAgCAAAAAHQEAAAAA",
  "base64",
);

test("private document routes, inspection, retry and exact download work with isolated storage and worker roles", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const pgConfig = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...pgConfig, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...pgConfig, user: "ojt_api_fixture" });
  const worker = new pg.Pool({ ...pgConfig, user: "ojt_document_check_fixture" });
  const maintenance = new pg.Pool({ ...pgConfig, user: "ojt_storage_maintenance_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end(), worker.end(), maintenance.end()]));

  const [candidate, other, apiActor, workerActor] = Array.from({ length: 4 }, () => randomUUID());
  await admin.query("insert into auth.users(id) values ($1), ($2), ($3), ($4)", [candidate, other, apiActor, workerActor]);

  const files = new Map();
  let simulateInterruptedUpload = false;
  const storage = id => async () => ({
    id,
    async upload(key, contents) {
      files.set(key, contents);
      if (simulateInterruptedUpload) throw new Error("Synthetic upload acknowledgement lost");
    },
    async download(key, size) {
      const bytes = files.get(key);
      assert.ok(bytes && bytes.length <= size);
      return bytes;
    },
    async remove(key) { files.delete(key); },
    async signDownload(key, expiresIn) {
      assert.equal(expiresIn, 300);
      return `https://storage.test/${key}?token=fixture`;
    },
  });
  const rateCounters = new Map();
  const app = createApp({ pool, cvStorage: storage(apiActor), webOrigin: "http://localhost:5173",
    authenticate: async token => ({ userId: token === "other.fixture.token" ? other : candidate }),
    rateStore: { async retryAfter(scope, subject, max) {
      if (scope !== "upload") return 0;
      const key = `${scope}:${subject}`;
      const count = (rateCounters.get(key) ?? 0) + 1;
      rateCounters.set(key, count);
      return count > max ? 60 : 0;
    } },
  });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, "listening");
  const root = `http://127.0.0.1:${server.address().port}/api/v1`;
  const request = (path, options = {}, isOther = false) => fetch(root + path, { ...options,
    headers: { Authorization: `Bearer ${isOther ? "other" : "owner"}.fixture.token` },
  });

  const pdf = await PDFDocument.create();
  pdf.addPage();
  const bytes = Buffer.from(await pdf.save());
  const upload = (id, { contents = bytes, category = "endorsement_letter", purpose = "submission",
    name = "form.pdf", type = "application/pdf", isOther = false } = {}) => {
    const body = new FormData();
    body.set("document_id", id);
    body.set("category", category);
    body.set("purpose", purpose);
    body.set("file", new Blob([contents], { type }), name);
    return request("/documents", { method: "POST", body }, isOther);
  };

  const submission = randomUUID();
  const template = randomUUID();
  assert.equal((await upload(submission, { category: "invalid" })).status, 422);
  assert.equal((await upload(submission, { contents: Buffer.from("invalid format") })).status, 415);
  assert.equal((await upload(submission, { contents: Buffer.alloc(10 * 1024 * 1024 + 1) })).status, 413);
  const first = await upload(submission);
  assert.equal(first.status, 202);
  assert.equal((await first.json()).status, "uploaded");
  assert.equal((await upload(submission)).status, 200);
  assert.equal((await upload(submission, { purpose: "template" })).status, 409);
  assert.equal((await request(`/documents/${submission}/file`)).status, 409);
  assert.equal((await request(`/documents/${submission}`, {}, true)).status, 404);
  assert.equal((await request(`/documents/${submission}/file`, {}, true)).status, 404);
  assert.deepEqual((await (await request("/documents", {}, true)).json()).items, []);

  assert.equal((await upload(template, { purpose: "template", category: "application_form" })).status, 202);
  const firstPage = await (await request("/documents?limit=1")).json();
  assert.equal(firstPage.items[0].id, template);
  assert.ok(firstPage.next_cursor);
  const lastPage = await (await request(`/documents?limit=1&cursor=${firstPage.next_cursor}`)).json();
  assert.equal(lastPage.items[0].id, submission);
  assert.equal((await request(`/documents?cursor=${firstPage.next_cursor}&purpose=template`)).status, 400);
  assert.equal((await request(`/documents?cursor=${firstPage.next_cursor}`, {}, true)).status, 400);

  let scannerUnavailable = true;
  const inspectOne = createDocumentCheckJob(worker, storage(workerActor), async () => {
    if (scannerUnavailable) throw new Error("Synthetic scanner outage");
    return "clean";
  });
  assert.equal(await inspectOne(), true);
  scannerUnavailable = false;
  await admin.query("update app.jobs set available_at=now()-interval '1 minute' where user_id=$1 and dedupe_key=$2",
    [candidate, submission]);
  assert.equal(await inspectOne(), true);
  assert.equal(await inspectOne(), true);
  assert.equal((await (await request(`/documents/${submission}`)).json()).status, "ready");
  const templateFile = await request(`/documents/${template}/file`);
  assert.equal(templateFile.status, 200);
  assert.match((await templateFile.json()).url, /storage\.test/);
  const submissionKey = [...files.keys()].find(key => key.includes(submission));
  files.set(submissionKey, Buffer.alloc(bytes.length, 1));
  assert.equal((await request(`/documents/${submission}/file`)).status, 503);
  files.set(submissionKey, bytes);

  const rejected = randomUUID();
  assert.equal((await upload(rejected)).status, 202);
  assert.equal(await createDocumentCheckJob(worker, storage(workerActor), async () => "infected")(), true);
  assert.equal((await (await request(`/documents/${rejected}`)).json()).failure_code, "unsafe_document");

  simulateInterruptedUpload = true;
  const interrupted = randomUUID();
  assert.equal((await upload(interrupted)).status, 503);
  const orphanKey = [...files.keys()].find(key => key.includes(interrupted));
  await admin.query(`update app.storage_grants set created_at=now()-interval '6 minutes',
    expires_at=now()-interval '3 minutes' where object_key in ($1,$2) and operation='create'`, [orphanKey, submissionKey]);
  const sweep = createCvOrphanSweep(maintenance, storage(workerActor), "document");
  assert.equal(await sweep(), true);
  assert.ok(!files.has(orphanKey) && files.has(submissionKey));
  assert.equal(await sweep(), false);

  assert.equal((await request("/cvs", { method: "POST" })).status, 415);
  assert.equal((await upload(randomUUID())).status, 429, "CV and document uploads must share an admission limit");

  // Advance the synthetic admission window before exercising all approved form categories.
  rateCounters.clear();
  simulateInterruptedUpload = false;
  for (const category of documentCategories) {
    for (const format of [{}, { name: "form.docx", type: docxType, contents: docx, isOther: true }]) {
      const id = randomUUID();
      assert.equal((await upload(id, { category, ...format })).status, 202);
      assert.equal(await inspectOne(), true);
      const metadata = await request(`/documents/${id}`, {}, format.isOther);
      const ready = await metadata.json();
      assert.equal(ready.category, category);
      assert.equal(ready.status, "ready", `Safety check failed for ${category} ${format.name ?? "form.pdf"}`);
      assert.equal(ready.media_type, format.type ?? "application/pdf");
    }
  }
});
