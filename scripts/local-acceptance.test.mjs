import assert from "node:assert/strict";
import { get } from "node:http";
import { randomUUID } from "node:crypto";
import { after, before, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";
import { PDFDocument, StandardFonts } from "pdf-lib";
import { documentCategories } from "@ojt-job-hunter/domain";

const isolatedFixture = !!process.env.OJT_LOCAL_FIXTURE_DB;
let origin = process.env.OJT_LOCAL_TEST_ORIGIN;
let fixture;
const options = { skip: !origin && !isolatedFixture, timeout: 240_000 };

before(async () => {
  if (isolatedFixture) {
    assert.equal(origin, undefined, "Select one acceptance environment.");
    const { startLocalFixture } = await import("./fixtures/local-acceptance-host.mjs");
    fixture = await startLocalFixture();
    origin = fixture.origin;
  }
  if (!origin) return;
  const address = new URL(origin);
  assert.equal(address.origin, origin);
  assert.equal(address.protocol, "http:");
  assert.equal(address.hostname, "127.0.0.1");
  assert.equal((await api("/gmail/connection")).mode, "fixture", "Use a disposable fixture workspace.");
});

after(async () => fixture?.close());

async function eventually(read) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(1_000);
  }
  assert.fail("Timed out waiting for the local fixture workflow.");
}

async function response(path, { method = "GET", body, headers = {} } = {}) {
  const multipart = body instanceof FormData;
  return fetch(new URL(path, origin), {
    method,
    headers: {
      ...(method !== "GET" ? { Origin: origin } : {}),
      ...(body !== undefined && !multipart ? { "Content-Type": "application/json" } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : multipart ? body : JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
}

async function api(path, options) {
  const result = await response(`/api/v1${path}`, options);
  const data = await result.json();
  assert.ok(result.ok, `${path} returned ${result.status}: ${JSON.stringify(data.error)}`);
  return data;
}

async function fileFixture(label) {
  const document = await PDFDocument.create();
  const font = await document.embedFont(StandardFonts.Helvetica);
  const page = document.addPage();
  [label, "Skills", "TypeScript", "PostgreSQL", "React", "Projects", "Built a job tracker with TypeScript"].forEach((line, index) => {
    page.drawText(line, { x: 30, y: 750 - index * 24, font, size: 12 });
  });
  return Buffer.from(await document.save());
}

function fileForm(fields, bytes, name) {
  const form = new FormData();
  for (const [key, value] of Object.entries(fields)) form.set(key, value);
  form.set("file", new Blob([bytes], { type: "application/pdf" }), name);
  return form;
}

test("independent browsers share the local workspace and the API rejects foreign requests", options, async context => {
  const browser = await chromium.launch({ executablePath: process.env.OJT_FIXTURE_BROWSER });
  context.after(() => browser.close());
  const firstContext = await browser.newContext();
  const secondContext = await browser.newContext();
  const first = await firstContext.newPage();
  const second = await secondContext.newPage();
  const externalRequests = [];
  const apiAuthorizations = [];
  for (const page of [first, second]) {
    await page.route("**/*", async route => {
      if (new URL(route.request().url()).origin !== origin) {
        externalRequests.push(route.request().url());
        return route.abort();
      }
      if (new URL(route.request().url()).pathname.startsWith("/api/v1/") && route.request().headers().authorization) {
        apiAuthorizations.push(route.request().method());
      }
      return route.continue();
    });
  }

  await first.goto(origin);
  await first.getByRole("heading", { name: "Candidate profile" }).waitFor();
  const name = `Local fixture ${randomUUID().slice(0, 8)}`;
  await first.getByLabel("Full name").fill(name);
  await first.getByRole("button", { name: "Save profile" }).click();
  await first.getByText("Profile saved.", { exact: true }).waitFor();
  await second.goto(`${origin}/tracker`);
  await second.getByRole("heading", { name: "Application tracker" }).waitFor();
  await second.reload();
  await second.getByRole("heading", { name: "Application tracker" }).waitFor();
  await second.getByRole("link", { name: "Profile & CV" }).click();
  await second.getByLabel("Full name").waitFor();
  assert.equal(await second.getByLabel("Full name").inputValue(), name);
  assert.deepEqual(externalRequests, []);
  assert.deepEqual(apiAuthorizations, []);
  assert.equal((await response("/api/v1/profile", { headers: { Origin: "https://foreign.test" } })).status, 403);
  for (const headers of [{ Host: "foreign.test" }, { "Sec-Fetch-Site": "cross-site" }]) {
    const status = await new Promise((resolve, reject) => {
      get(new URL("/api/v1/profile", origin), { headers }, result => {
        result.resume();
        resolve(result.statusCode);
      }).on("error", reject);
    });
    assert.equal(status, 403);
  }
  assert.equal((await response("/api/v1/profile", { method: "PATCH", headers: { Origin: "null" }, body: {} })).status, 403);
  const profile = await api("/profile");
  assert.equal((await response("/api/v1/profile", { method: "PATCH", body: {
    expected_version: profile.version, full_name: name, user_id: randomUUID(),
  } })).status, 422);
});

test("local services scan files, review a replacement, dispatch once, extract a reply and export both methods", options, async () => {
  assert.deepEqual((await api("/applications")).items, [], "Start with an empty fixture tracker.");
  const marker = randomUUID().slice(0, 8);
  const bytes = await fileFixture(`Fixture ${marker}`);
  const cvId = randomUUID();
  const profile = await api("/profile");
  await api("/cvs", { method: "POST", body: fileForm({ cv_id: cvId }, bytes, `cv-${marker}.pdf`) });
  await eventually(async () => (await api("/cvs")).items.find(item => item.id === cvId && item.status === "ready"));
  await api(`/cvs/${cvId}/activate`, { method: "POST", body: { expected_version: profile.version } });

  const documents = new Map();
  for (const category of documentCategories) {
    const id = randomUUID();
    documents.set(category, id);
    await api("/documents", { method: "POST",
      body: fileForm({ document_id: id, category, purpose: "submission" }, bytes, `${category}-${marker}.pdf`) });
  }
  await eventually(async () => {
    const ready = (await api("/documents?status=ready")).items;
    return [...documents.values()].every(id => ready.some(file => file.id === id));
  });
  const endorsement = documents.get("endorsement_letter");
  const originalUrl = (await api(`/documents/${endorsement}/file`)).url;
  assert.equal((await fetch(new URL("/rest/v1/applications", originalUrl))).status, 404);
  const downloaded = await fetch(originalUrl);
  assert.equal(downloaded.status, 200);
  assert.deepEqual(Buffer.from(await downloaded.arrayBuffer()), bytes);
  const publicObject = new URL(originalUrl);
  publicObject.pathname = publicObject.pathname.replace("/object/sign/", "/object/public/");
  publicObject.search = "";
  assert.equal((await fetch(publicObject)).ok, false);
  const forged = new URL(originalUrl);
  forged.pathname = forged.pathname.replace(endorsement, randomUUID());
  assert.equal((await fetch(forged)).ok, false);


  const ruleId = randomUUID();
  await api("/rules", { method: "POST", body: {
    rule_id: ruleId, name: `Fixture rule ${marker}`,
    target_titles: ["Software Engineer Intern", "Full-Stack Developer"], min_match_score: 0,
  } });
  const direct = await eventually(async () => (await api("/applications")).items.find(item => item.company === "Fixture Labs"
    && item.workflow_state === "needs_review"));
  const initial = await api(`/applications/${direct.id}`);
  const requirement = initial.draft.document_requirements.find(item => item.category === "endorsement_letter");
  assert.ok(requirement, "The fixture posting requires an endorsement letter.");
  const replacement = randomUUID();
  const replacementBytes = await fileFixture(`Approved replacement ${marker}`);
  await api("/documents", { method: "POST",
    body: fileForm({ document_id: replacement, category: "endorsement_letter", purpose: "submission" },
      replacementBytes, `replacement-${marker}.pdf`) });
  await eventually(async () => (await api(`/documents/${replacement}`)).status === "ready");
  const revised = await api(`/applications/${direct.id}/draft`, { method: "PATCH",
    body: { expected_version: initial.application.version, documents: [{ requirement_id: requirement.id, document_id: replacement }] } });
  const rejected = await response(`/api/v1/applications/${direct.id}/approve`, { method: "POST", body: {
    expected_version: initial.application.version, draft_id: initial.draft.id,
  } });
  assert.equal(rejected.status, 409);
  await api(`/applications/${direct.id}/approve`, { method: "POST", body: {
    expected_version: revised.application.version, draft_id: revised.draft.id,
  } });

  const mailed = await eventually(async () => {
    const detail = await api(`/applications/${direct.id}`);
    return detail.application.status === "replied" ? detail : null;
  });
  assert.match(mailed.sent.gmail_message_id, /^fixture-message-/);
  assert.equal(mailed.messages.filter(message => message.direction === "outbound").length, 1);
  assert.ok(mailed.action_items.some(item => /transcript of records/i.test(item.text)));
  const sent = await api(`/applications/${direct.id}/files/${replacement}`);
  assert.deepEqual(Buffer.from(await (await fetch(sent.url)).arrayBuffer()), replacementBytes);

  const portal = await eventually(async () => (await api("/applications")).items.find(item => item.company === "Fixture Studio"
    && item.method === "external_portal" && item.workflow_state === "portal_ready"));
  await api(`/applications/${portal.id}/portal-submission`, { method: "POST", body: { expected_version: portal.version } });
  const filtered = await api("/applications?method=external_portal&sort=applied_at&direction=desc");
  assert.ok(filtered.items.some(item => item.id === portal.id));
  assert.ok(filtered.items.every(item => item.method === "external_portal"));
  for (const format of ["csv", "xlsx"]) {
    const file = await response(`/api/v1/exports/applications?format=${format}`);
    assert.equal(file.status, 200);
    const contents = Buffer.from(await file.arrayBuffer());
    if (format === "csv") {
      assert.match(contents.toString(), /Fixture Labs/);
      assert.match(contents.toString(), /Fixture Studio/);
    } else assert.equal(contents.subarray(0, 2).toString(), "PK");
  }
});

test("concurrent bootstrap preserves the singleton and SQL denies absent or mismatched scopes", {
  skip: !isolatedFixture && (!origin || process.env.OJT_LOCAL_TEST_DATABASE !== "1"),
}, async () => {
  if (fixture) {
    const initial = await api("/profile");
    const db = await fixture.api.connect();
    try {
      assert.equal(initial.user_id, fixture.workspaceId);
      await assertWorkspaceScope(db, initial.user_id);
    } finally { db.release(); }
    return;
  }
  const { privateState, provisionWorkspace } = await import("./local-bootstrap.mjs");
  const { serviceSettings } = await import("./local-services.mjs");
  const { default: pg } = await import("pg");
  const { readFile } = await import("node:fs/promises");
  // Run only against the disposable installation created by the local launcher.
  await readFile(new URL("../.local/credentials.json", import.meta.url));
  const credentials = await privateState(new URL("../.local", import.meta.url).pathname);
  const { adminUrl } = serviceSettings(credentials);
  const initial = await api("/profile");
  async function bootstrapAgain() {
    const client = new pg.Client({ connectionString: adminUrl });
    await client.connect();
    try {
      await client.query("begin");
      const workspace = await provisionWorkspace(client);
      await client.query("commit");
      return workspace;
    } finally {
      await client.end();
    }
  }
  assert.deepEqual(await Promise.all([bootstrapAgain(), bootstrapAgain()]), [initial.user_id, initial.user_id]);
  assert.deepEqual(await api("/profile"), initial);

  const restricted = new URL(adminUrl);
  restricted.username = "ojt_local_api";
  restricted.password = credentials.api;
  const db = new pg.Client({ connectionString: restricted.href });
  await db.connect();
  try {
    await assertWorkspaceScope(db, initial.user_id);
  } finally {
    await db.end();
  }
});

async function assertWorkspaceScope(db, owner) {
  assert.equal((await db.query("select user_id from app.profiles")).rowCount, 0);
  assert.equal((await db.query("select app.current_workspace() as id")).rows[0].id, owner);
  await db.query("begin");
  try {
    await db.query("select set_config('app.user_id', $1, true)", [randomUUID()]);
    assert.equal((await db.query("select user_id from app.profiles")).rowCount, 0);
    await db.query("select set_config('app.user_id', $1, true)", [owner]);
    assert.equal((await db.query("select user_id from app.profiles")).rowCount, 1);
  } finally { await db.query("rollback"); }
  assert.equal((await db.query("select user_id from app.profiles")).rowCount, 0);
  await assert.rejects(db.query("select * from app.local_workspace"), { code: "42501" });
}
