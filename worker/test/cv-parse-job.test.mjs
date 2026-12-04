import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { extractCvInWorker } from "../dist/handlers/cv-document.js";
import { createCvParseJob } from "../dist/handlers/cv-parse-job.js";

const fixtureDocx = Buffer.from(
  "UEsDBBQAAAAIAGEAhV2Gg1+ArQAAAC4BAAARAAAAd29yZC9kb2N1bWVudC54bWyEkMEOgjAQRH+FcDaUePDQIB9gPGDwB0pZAWm7zXZN4e9NSYweTLi82cPMJDtVlD3qlwXH2WKNCzKe85HZSyGCHsGqUKAHt1jzQLKKQ4E0iIjUe0INIUxusEYcy/IkrJpcXldRdtivSX0CJXDdzpMxoRLpTqSNm+PXdl89tJomz4eswcADQXu77sYawido3u+/YJcxKT0DZZ6QkVcPf1Li84X4LlS/AQAA//8DAFBLAwQUAAAACABhAIVdxxwXPBAAAAAIAAAAEwAAAFtDb250ZW50X1R5cGVzXS54bWyyCaksSC3WtwMAAAD//wMAUEsBAhQAFAAAAAgAYQCFXYaDX4CtAAAALgEAABEAAAAAAAAAAAAAAAAAAAAAAHdvcmQvZG9jdW1lbnQueG1sUEsBAhQAFAAAAAgAYQCFXcccFzwQAAAACAAAABMAAAAAAAAAAAAAAAAA3AAAAFtDb250ZW50X1R5cGVzXS54bWxQSwUGAAAAAAIAAgCAAAAAHQEAAAAA",
  "base64",
);
const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

function pdfFixture(lines, encrypted = false) {
  const content = `BT /F1 12 Tf 20 750 Td ${lines.map(line => `(${line}) Tj 0 -18 Td`).join(" ")} ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
    `<< /Length ${content.length} >>\nstream\n${content}\nendstream`,
  ];
  if (encrypted) {
    const bytes = "00".repeat(32);
    objects.push(`<< /Filter /Standard /V 1 /R 2 /P -4 /O <${bytes}> /U <${bytes}> >>`);
  }
  let pdf = "%PDF-1.4\n";
  const positions = [];
  for (const [index, object] of objects.entries()) {
    positions.push(pdf.length);
    pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  const start = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const position of positions) pdf += `${String(position).padStart(10, "0")} 00000 n \n`;
  const encryption = encrypted ? " /Encrypt 6 0 R /ID [<1111111111111111><1111111111111111>]" : "";
  return Buffer.from(pdf + `trailer\n<< /Root 1 0 R /Size ${objects.length + 1}${encryption} >>\nstartxref\n${start}\n%%EOF\n`);
}

test("DOCX and PDF parsing preserve addressable skill and project evidence", async () => {
  const word = await extractCvInWorker(fixtureDocx, docxType);
  assert.deepEqual(word.evidence.skills.map(skill => skill.name), ["TypeScript", "PostgreSQL"]);
  assert.equal(word.evidence.projects[0].reference, "paragraph 4");
  const pdf = await extractCvInWorker(pdfFixture(["Skills", "TypeScript", "Projects", "Job tracker prototype"]), "application/pdf");
  assert.equal(pdf.evidence.skills[0].name, "TypeScript");
  assert.equal(pdf.evidence.projects[0].reference, "page 1, line 4");
  assert.deepEqual(await extractCvInWorker(pdfFixture([]), "application/pdf"), { failure: "no_extractable_text" });
  assert.deepEqual(await extractCvInWorker(pdfFixture(["Fixture"], true), "application/pdf"), { failure: "encrypted_file" });
  assert.deepEqual(await extractCvInWorker(Buffer.from("invalid ZIP"), docxType), { failure: "unsafe_document" });
});

test("the leased parse worker makes ready CVs activatable and preserves them after an unsafe replacement", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const { createApp } = await import("../../server/dist/http/app.js");
  const config = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const worker = new pg.Pool({ ...config, user: "ojt_cv_worker_fixture" });
  const api = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  context.after(() => Promise.all([admin.end(), worker.end(), api.end()]));
  const owner = randomUUID();
  const identity = randomUUID();
  const readyId = randomUUID();
  const failedId = randomUUID();
  await admin.query("insert into auth.users(id) values ($1),($2)", [owner, identity]);
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  const objects = new Map();
  for (const id of [readyId, failedId]) {
    const key = `${owner}/cv/${id}/original.docx`;
    objects.set(key, fixtureDocx);
    await admin.query(
      `insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest)
       values ($1,$2,'cv.docx',$3,$4,$5,$6,$6)`,
      [owner, id, docxType, key, fixtureDocx.length, createHash("sha256").update(fixtureDocx).digest()],
    );
  }
  async function enqueue(id) {
    await admin.query(
      `insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
       values ($1,'parse_cv',$2,$3,now()-interval '2 days',3)`,
      [owner, id, { cv_version_id: id }],
    );
  }
  const actor = async () => ({
    id: identity,
    download: async (key) => {
      assert.equal((await admin.query("select operation from app.storage_grants where service_auth_uid=$1 and object_key=$2",
        [identity, key])).rows[0].operation, "read");
      return objects.get(key);
    },
  });
  await enqueue(readyId);
  assert.equal(await createCvParseJob(worker, actor, async () => "clean")(), true);
  await enqueue(failedId);
  assert.equal(await createCvParseJob(worker, actor, async () => "infected")(), true);

  const app = createApp({ pool: api, webOrigin: "http://localhost:5173", rateStore: { retryAfter: async () => 0 },
    authenticate: async () => ({ userId: owner }) });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const base = `http://127.0.0.1:${server.address().port}/api/v1/cvs`;
  const headers = { Authorization: "Bearer ey.a.b", "Content-Type": "application/json" };
  const detail = id => fetch(`${base}/${id}`, { headers });
  const activate = (id, expected_version) => fetch(`${base}/${id}/activate`, {
    method: "POST", headers, body: JSON.stringify({ expected_version }),
  });
  const first = await (await fetch(`${base}?limit=1`, { headers })).json();
  const second = await (await fetch(`${base}?limit=1&cursor=${first.next_cursor}`, { headers })).json();
  assert.deepEqual(new Set([...first.items, ...second.items].map(cv => cv.id)), new Set([readyId, failedId]));
  const good = await (await detail(readyId)).json();
  assert.equal(good.status, "ready");
  assert.equal(good.extraction.skills[0].name, "TypeScript");
  assert.equal((await detail(randomUUID())).status, 404);
  const bad = await (await detail(failedId)).json();
  assert.equal(bad.status, "failed");
  assert.equal(bad.failure_code, "unsafe_document");
  assert.equal(bad.extraction, null);
  const active = await activate(readyId, 1);
  assert.equal(active.status, 200);
  assert.equal((await active.json()).active_cv_version_id, readyId);
  assert.equal((await activate(failedId, 2)).status, 409);
  assert.equal((await activate(readyId, 1)).status, 409);
  assert.equal((await (await detail(readyId)).json()).is_active, true);
});
