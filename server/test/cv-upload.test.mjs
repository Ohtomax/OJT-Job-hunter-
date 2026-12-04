import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { createCvOrphanSweep } from "../dist/modules/cv/cv-orphan-sweep.js";

const pdf = Buffer.from("%PDF-1.4\n% Synthetic CV fixture\n%%EOF");
const docx = Buffer.from(
  "UEsDBBQAAAAIANC+hF1As8lTEgAAAAoAAAATAAAAW0NvbnRlbnRfVHlwZXNdLnhtbLJJy6woKS1K1bcDAAAA//8DAFBLAwQUAAAACADQvoRdQLPJUxIAAAAKAAAAEQAAAHdvcmQvZG9jdW1lbnQueG1ssknLrCgpLUrVtwMAAAD//wMAUEsBAhQAFAAAAAgA0L6EXUCzyVMSAAAACgAAABMAAAAAAAAAAAAAAAAAAAAAAFtDb250ZW50X1R5cGVzXS54bWxQSwECFAAUAAAACADQvoRdQLPJUxIAAAAKAAAAEQAAAAAAAAAAAAAAAABDAAAAd29yZC9kb2N1bWVudC54bWxQSwUGAAAAAAIAAgCAAAAAhAAAAAAA",
  "base64",
);
const docxType = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

async function start(context, opts) {
  const app = createApp({ webOrigin: "http://localhost:5173", rateStore: { retryAfter: async () => 0 }, ...opts });
  const server = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve())));
  await once(server, "listening");
  const url = `http://127.0.0.1:${server.address().port}/api/v1/cvs`;
  return (id, contents, filename = "cv.pdf", type = "application/pdf") => {
    const body = new FormData();
    body.set("cv_id", id);
    body.set("file", new Blob([contents], { type }), filename);
    return fetch(url, { method: "POST", headers: { Authorization: "Bearer ey.a.b" }, body });
  };
}

test("CV upload rejects malformed metadata, mismatched signatures and oversize bytes before Storage", async (context) => {
  const upload = await start(context, {
    pool: { connect: async () => { throw new Error("the database must not receive invalid uploads"); } },
    authenticate: async () => ({ userId: randomUUID() }),
    cvStorage: async () => { throw new Error("storage must not receive invalid uploads"); },
  });
  assert.equal((await upload("invalid-id", pdf)).status, 422);
  assert.equal((await upload(randomUUID(), Buffer.from("invalid"))).status, 415);
  assert.equal((await upload(randomUUID(), pdf, "cv.docx", docxType)).status, 415);
  const oversize = Buffer.alloc(10 * 1024 * 1024 + 1);
  pdf.copy(oversize);
  assert.equal((await upload(randomUUID(), oversize)).status, 413);
});

test("PDF/DOCX source files, retries, parse jobs and storage recovery are durable", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async (context) => {
  const fixtureConfig = {
    host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture",
  };
  const admin = new pg.Pool({ ...fixtureConfig, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...fixtureConfig, user: "ojt_api_fixture" });
  const maintenance = new pg.Pool({ ...fixtureConfig, user: "ojt_storage_maintenance_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end(), maintenance.end()]));
  const owner = randomUUID();
  const service = randomUUID();
  const worker = randomUUID();
  await admin.query("insert into auth.users(id) values ($1), ($2), ($3)", [owner, service, worker]);
  const objects = new Map();
  let blockRemoval = false;
  const storage = async () => ({
    id: service,
    upload: async (key, contents) => {
      assert.equal(objects.has(key), false);
      assert.equal((await admin.query("select user_id from app.storage_grants where object_key=$1 and operation='create'", [key])).rows[0].user_id, owner);
      objects.set(key, contents);
    },
    remove: async (key) => {
      if (blockRemoval) throw new Error("storage unavailable");
      objects.delete(key);
    },
  });
  const upload = await start(context, { pool, authenticate: async () => ({ userId: owner }), cvStorage: storage });
  const pdfId = randomUUID();
  const created = await upload(pdfId, pdf);
  assert.equal(created.status, 202);
  const cv = await created.json();
  assert.equal(cv.id, pdfId);
  assert.equal(cv.status, "uploaded");
  assert.equal(cv.size_bytes, pdf.length);
  assert.equal((await upload(pdfId, pdf)).status, 200);
  assert.equal((await upload(pdfId, Buffer.concat([pdf, Buffer.from("different")]))).status, 409);
  assert.equal((await upload(randomUUID(), docx, "cv.docx", docxType)).status, 202);
  assert.equal(objects.size, 2);

  const concurrentId = randomUUID();
  const both = await Promise.all([upload(concurrentId, pdf), upload(concurrentId, pdf)]);
  assert.deepEqual(both.map(response => response.status).sort(), [200, 202]);
  assert.equal(objects.size, 3);
  const jobs = await admin.query("select dedupe_key from app.jobs where user_id=$1 and kind='parse_cv'", [owner]);
  assert.equal(jobs.rowCount, 3);

  const failureId = randomUUID();
  await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
    values ($1,'parse_cv',$2,'{}',now(),1)`, [owner, failureId]);
  blockRemoval = true;
  assert.equal((await upload(failureId, pdf)).status, 503);
  assert.equal((await admin.query("select id from app.cv_versions where user_id=$1 and id=$2", [owner, failureId])).rowCount, 0);
  assert.equal(objects.size, 4);
  const orphan = [...objects.keys()].find(key => key.includes(failureId));
  await admin.query(`update app.storage_grants set created_at=now()-interval '6 minutes',
    expires_at=now()-interval '3 minutes' where object_key=$1`, [orphan]);
  // Retire the already removed loser from the retry race so only the interrupted upload is due here.
  await admin.query(`delete from app.storage_grants where user_id=$1 and object_key like $2 and object_key <> all($3)`,
    [owner, `%/${concurrentId}/%`, [...objects.keys()]]);
  blockRemoval = false;
  const sweep = createCvOrphanSweep(maintenance, async () => ({ ...await storage(), id: worker }));
  assert.equal(await sweep(), true);
  assert.equal(objects.has(orphan), false);
  assert.equal((await admin.query("select id from app.storage_grants where object_key=$1", [orphan])).rowCount, 0);
  assert.equal((await admin.query("select id from app.cv_versions where user_id=$1", [owner])).rowCount, 3);
});
