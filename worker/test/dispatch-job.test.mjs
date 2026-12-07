import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { renderLetterPdf } from "@ojt-job-hunter/server/letter-pdf";
import { createTokenEncryption } from "@ojt-job-hunter/server/token-envelope";
import { buildApplicationMessage, validArtifactOrder } from "../dist/adapters/application-message.js";
import { createGmailTransport } from "../dist/adapters/gmail-send.js";
import { createDispatchWorker } from "../dist/handlers/dispatch-job.js";

const subject = "INTERN – Alex Cruz";
const body = "I’m applying for the Software Engineer Intern role.\n\nPlease see my CV and cover letter.";
const from = "candidate@example.test";
const to = "controlled-inbox@example.test";
const hash = buffer => createHash("sha256").update(buffer).digest();
const sendScope = "https://www.googleapis.com/auth/gmail.send";
const readScope = "https://www.googleapis.com/auth/gmail.readonly";
const composeId = id => `<ojt-${id}@applications.ojt-job-hunter.invalid>`;

function readMime(bytes) {
  const message = bytes.toString("utf8");
  const [headers] = message.split("\r\n\r\n");
  const boundary = /boundary="([^"\r\n]+)"/.exec(headers)[1];
  const parts = message.split(`--${boundary}`).slice(1, -1).map(part => {
    const [metadata, contents] = part.split("\r\n\r\n", 2);
    return { metadata, bytes: Buffer.from(contents.trim(), "base64") };
  });
  const encodedSubject = /^Subject: ([^\r\n]+(?:\r\n [^\r\n]+)*)/m.exec(headers)[1];
  const decoded = [...encodedSubject.matchAll(/=\?UTF-8\?B\?([^?]+)\?=/g)].map(part => Buffer.from(part[1], "base64").toString("utf8")).join("");
  return { headers, subject: decoded, parts };
}

test("MIME preserves subject spacing, Unicode, and attachment bytes across deterministic rebuilds", () => {
  const attachment = Buffer.from("fixture bytes");
  const input = { from, to, subject: `  ${subject} ${"仕事 ".repeat(20)}  `, text: body, messageId: composeId(randomUUID()),
    draftCreatedAt: "2026-12-05T03:00:00Z", attachments: [{ artifact: { kind: "cv", file_id: randomUUID(),
      filename: "Résumé.pdf", media_type: "application/pdf", size_bytes: attachment.length }, contents: attachment }] };
  const bytes = buildApplicationMessage(input);
  assert.deepEqual(buildApplicationMessage(input), bytes);
  const decoded = readMime(bytes);
  assert.equal(decoded.subject, input.subject);
  assert.equal(decoded.parts[0].bytes.toString().replace(/\r\n/g, "\n"), body);
  assert.deepEqual(decoded.parts[1].bytes, attachment);
  assert.match(decoded.parts[1].metadata, /filename\*=UTF-8''R%C3%A9sum%C3%A9.pdf/);
  assert.throws(() => buildApplicationMessage({ ...input, subject: "Subject\r\nBcc: injected@example.test" }));
});

test("a manifest supports ten supplementary files and bounds decoded bytes before MIME assembly", () => {
  const cv = { kind: "cv", file_id: randomUUID(), size_bytes: 5 * 1024 * 1024 };
  const documents = Array.from({ length: 10 }, () => ({ kind: "ojt_document", file_id: randomUUID(), size_bytes: 1024 * 1024 }));
  assert.ok(validArtifactOrder([cv, ...documents]));
  assert.ok(!validArtifactOrder([{ ...cv, size_bytes: cv.size_bytes + 1 }, ...documents]));
  assert.ok(!validArtifactOrder([cv, ...documents, { ...documents[0], file_id: randomUUID(), size_bytes: 1 }]));
  assert.ok(!validArtifactOrder([cv, ...documents, { ...cv, kind: "cover_letter" }]));
});

test("the Gmail client verifies mailbox ownership and treats an ambiguous response as a single uncertain call", async context => {
  const client = createGmailTransport({ clientId: "synthetic-client", clientSecret: "synthetic-only" });
  let sendCalls = 0;
  let mailbox = from;
  context.mock.method(globalThis, "fetch", async (address, options) => {
    assert.equal(options.redirect, "error");
    if (address === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("grant_type"), "refresh_token");
      return Response.json({ access_token: "synthetic-access", token_type: "Bearer", scope: sendScope });
    }
    assert.equal(options.headers.Authorization, "Bearer synthetic-access");
    if (address.endsWith("/profile")) return Response.json({ emailAddress: mailbox });
    assert.equal(address, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    sendCalls += 1;
    if (sendCalls === 1) return Response.json({ error: { code: 503, errors: [{ reason: "backendError" }] } }, { status: 503 });
    return Response.json({ error: { code: 429, errors: [{ reason: "userRateLimitExceeded" }] } }, { status: 429, headers: { "Retry-After": "120" } });
  });
  const access = await client.access(Buffer.from("synthetic-grant"), from);
  assert.deepEqual(await client.send(access, Buffer.from("mime fixture")), { kind: "unknown" });
  assert.equal(sendCalls, 1);
  assert.deepEqual(await client.send(access, Buffer.from("mime fixture")), { kind: "nonaccepted", reason: "gmail_rate_limited", retrySeconds: 120 });
  mailbox = "other@example.test";
  await assert.rejects(client.access(Buffer.from("synthetic-grant"), from), error => error.constructor.name === "GmailReauthorization");
});

test("a synthetic mailbox receives the verified CV and letter and receipts, uncertainty, and attempts stay atomic", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const settings = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...settings, user: "ojt_fixture" });
  const worker = new pg.Pool({ ...settings, user: "ojt_dispatch_fixture" });
  const dispatchFixture = await admin.connect();
  await dispatchFixture.query("select pg_advisory_lock(61205000600)");
  context.after(async () => {
    await dispatchFixture.query("select pg_advisory_unlock(61205000600)");
    dispatchFixture.release();
    await Promise.all([admin.end(), worker.end()]);
  });
  const actor = randomUUID();
  await admin.query("insert into auth.users(id) values($1)", [actor]);
  const cvBytes = Buffer.from("%PDF-1.7\nsynthetic test CV\n%%EOF");
  const letterText = "Application Tracker is a TypeScript project.\n\nThank you for reviewing my application.";
  const pdf = await renderLetterPdf(letterText);
  const keys = new Map();
  const encryption = createTokenEncryption({
    async generate(keyRef, binding) {
      const wrappedKey = randomBytes(32);
      const plaintext = randomBytes(32);
      keys.set(wrappedKey.toString("hex"), { plaintext: Buffer.from(plaintext), binding });
      return { wrappedKey, plaintext, keyRef };
    },
    async unwrap({ wrappedKey }, binding) {
      const record = keys.get(Buffer.from(wrappedKey).toString("hex"));
      assert.deepEqual(binding, record.binding);
      return Buffer.from(record.plaintext);
    },
    async rewrap() { throw new Error("unexpected rewrap"); },
  }, "fixture-key");
  const objects = new Map();

  async function queued(title, approved, withDocument = false, postingDescription) {
    const user = randomUUID(), mailbox = randomUUID(), rule = randomUUID(), cv = randomUUID();
    const envelope = await encryption.seal(Buffer.from("synthetic-refresh-token"), { purpose: "gmail_refresh", userId: user, recordId: mailbox });
    await admin.query("insert into auth.users(id) values($1)", [user]);
    await admin.query("insert into app.profiles(user_id,full_name) values($1,'Alex Cruz')", [user]);
    const sender = `${user}@example.test`;
    await admin.query(`insert into app.gmail_connections(user_id,id,google_subject,mailbox_email,scopes,state,connected_at,
      token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version)
      values($1,$2,$3,$4,$5,'connected',now(),$6,$7,$8,$9,$10,$11)`, [user, mailbox, user, sender,
      ["openid", sendScope, readScope], envelope.ciphertext, envelope.wrappedKey, envelope.keyRef, envelope.nonce, envelope.authTag, envelope.version]);
    await admin.query(`insert into app.rules(user_id,id,name,mode,target_titles,request_digest) values($1,$2,'Send fixture',$3,array['Intern'],$4)`,
      [user, rule, approved ? "approval_queue" : "auto_send", hash(cvBytes)]);
    const cvKey = `${user}/cv/${cv}/original.pdf`;
    const cvHash = hash(cvBytes);
    await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
      parse_state,extracted_text,structured_cv,parser_version) values($1,$2,'Alex CV.pdf','application/pdf',$3,$4,$5,$5,'ready','Fixture','{}','fixture')`,
    [user, cv, cvKey, cvBytes.length, cvHash]);
    const [role] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      values($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now()) returning id`, [user, title])).rows;
    const instructions = { recipient_excerpt: `Send your CV to ${to}.`, subject_excerpt: "Use subject INTERN – [Full Name].",
      letter_excerpt: "Attach a cover letter PDF.", letter_format: "pdf" };
    const ojtQuote = "Attach your endorsement letter.";
    const description = postingDescription ?? `Required skills: TypeScript${withDocument ? `\n${ojtQuote}` : ""}`;
    const [source] = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,company,title,description,
      application_method,recruiter_email,subject_template,cover_letter_required,instructions,content_sha256,first_seen_at,last_seen_at,availability)
      values($1,$2,'linkedin','fixture',$2::uuid::text,'Fixture Labs',$3,$7,'direct_email',$4,'INTERN – [Full Name]',
        true,$5,$6,now(),now(),'open') returning id`, [user, role.id, title, to, instructions, cvHash, description])).rows;
    const pinned = { content_hash: cvHash.toString("hex") };
    const [application] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,
      rule_id,rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
      values($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{}',$7,'{}','fixture',80,'queued') returning id`, [user, role.id, title, rule, cv, source.id, pinned])).rows;
    const draft = randomUUID();
    const path = `${user}/letters/${application.id}/${draft}/cover-letter.pdf`;
    await admin.query(`insert into app.drafts(id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
      recipient,subject,body_text,cover_letter_text,portal_answers,claim_citations,letter_object_key,letter_filename,letter_sha256,letter_size,
      created_by,document_review_required,document_requirements)
      values($1,$2,$3,1,$4,$5,$6,'fixture',$7,$8,$9,$10,'[]','[]',$11,'cover-letter.pdf',$12,$13,'worker',$14,$15)`,
    [draft, user, application.id, cv, source.id, pinned, to, subject, body, letterText, path, hash(pdf), pdf.length, withDocument,
      JSON.stringify(withDocument ? [{ id: "endorsement_letter", category: "endorsement_letter", label: "Endorsement Letter", source_quote: ojtQuote }] : [])]);
    let attachment;
    if (withDocument) {
      attachment = Buffer.from("Pinned synthetic endorsement");
      for (const [index, contents] of [attachment, Buffer.from("Newer library version")].entries()) {
        const id = randomUUID();
        const key = `${user}/documents/${id}/${randomUUID()}/original.pdf`;
        await admin.query(`insert into app.documents(user_id,id,category,purpose,original_filename,media_type,byte_size,
          object_key,sha256,request_digest,status,check_started_at,check_finished_at)
          values($1,$2,'endorsement_letter','submission','endorsement.pdf','application/pdf',$3,$4,$5,$5,'ready',now(),now())`,
        [user, id, contents.length, key, hash(contents)]);
        if (index === 0) await admin.query(`insert into app.draft_documents values($1,$2,$3,$4,0,'endorsement_letter','candidate','Approved file')`,
          [user, application.id, draft, id]);
        objects.set(key, contents);
      }
    }
    const [row] = (await admin.query("update app.applications set current_draft_id=$2,approved_draft_id=$3 where id=$1 returning version",
      [application.id, draft, approved ? draft : null])).rows;
    const [job] = (await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values($1,'dispatch',$2,$3,clock_timestamp()-interval '12 days',5) returning id`,
    [user, application.id, { application_id: application.id, application_version: Number(row.version), draft_id: draft }])).rows;
    objects.set(cvKey, cvBytes);
    objects.set(path, pdf);
    return { user, application: application.id, mailbox, job: job.id, draft, sender, cvKey, path, attachment };
  }

  const storage = async () => ({ id: actor, async download(key) {
    const { rowCount } = await admin.query(`select from app.storage_grants g join app.jobs j on j.id=g.job_id and j.lease_token=g.lease_token
      where g.object_key=$1 and g.operation='read' and g.service_auth_uid=$2 and j.state='running' and g.expires_at>now()`, [key, actor]);
    assert.ok(rowCount > 0);
    return objects.get(key);
  } });

  let active;
  let failReceipt = true;
  let replyKind = "accepted";
  const mailboxInbox = [];
  let fetchSend = 0;
  const client = createGmailTransport({ clientId: "fixture-client", clientSecret: "fixture-only" });
  context.mock.method(globalThis, "fetch", async (url, options) => {
    if (url === "https://oauth2.googleapis.com/token") {
      assert.equal(options.body.get("refresh_token"), "synthetic-refresh-token");
      return Response.json({ access_token: "fixture-mailbox-access", token_type: "Bearer" });
    }
    assert.equal(options.headers.Authorization, "Bearer fixture-mailbox-access");
    if (url.endsWith("/profile")) return Response.json({ emailAddress: active.sender });
    assert.equal(url, "https://gmail.googleapis.com/gmail/v1/users/me/messages/send");
    fetchSend += 1;
    const [before] = (await admin.query("select workflow from app.applications where id=$1", [active.application])).rows;
    assert.equal(before.workflow, "sending");
    const raw = Buffer.from(JSON.parse(options.body).raw, "base64url");
    const parsed = readMime(raw);
    assert.match(parsed.headers, /To: controlled-inbox@example\.test/);
    assert.ok(parsed.headers.includes(`Message-ID: ${composeId(active.application)}`));
    assert.equal(parsed.subject, subject);
    assert.equal(parsed.parts[0].bytes.toString().replace(/\r\n/g, "\n"), body);
    assert.deepEqual(parsed.parts[1].bytes, cvBytes);
    assert.deepEqual(parsed.parts[2].bytes, pdf);
    if (active.attachment) assert.deepEqual(parsed.parts[3].bytes, active.attachment);
    if (replyKind === "unknown") return Response.json({ error: { code: 502, errors: [{ reason: "backendError" }] } }, { status: 502 });
    if (replyKind === "rejected") return Response.json({ error: { code: 400, errors: [{ reason: "badRequest" }] } }, { status: 400 });
    if (replyKind === "reauthentication") return Response.json({ error: { code: 401, errors: [{ reason: "authError" }] } }, { status: 401 });
    mailboxInbox.push(raw);
    return Response.json({ id: `message-${active.application}`, threadId: `thread-${active.application}` });
  });

  const instrumented = {
    query: (...args) => worker.query(...args),
    async connect() {
      const db = await worker.connect();
      return { release: discard => db.release(discard), async query(sql, args) {
        if (failReceipt && sql.startsWith("select app.finish_dispatch(")) {
          failReceipt = false;
          throw new Error("synthetic receipt write failure");
        }
        return db.query(sql, args);
      } };
    },
  };
  const send = createDispatchWorker(instrumented, { storage, allows: recipient => recipient === to,
    send: client.send, access: { encryption, exchange: client.access } });
  const state = async item => (await admin.query(`select a.workflow,a.applied_at,a.derived_status,d.state,d.subject,d.body_text,
      d.gmail_message_id,d.gmail_thread_id,d.attachment_manifest,d.payload_sha256,d.rejection_history
    from app.applications a left join app.dispatches d on d.application_id=a.id where a.id=$1`, [item.application])).rows[0];
  const followOns = async item => (await admin.query("select kind,payload from app.jobs where user_id=$1 and kind<>'dispatch'", [item.user])).rows;

  for (const approved of [false, true]) {
    active = await queued(approved ? "Approved Intern" : "Automatic Intern", approved);
    assert.equal(await send(), true);
    const stored = await state(active);
    assert.deepEqual([stored.workflow, stored.state, stored.derived_status, stored.subject, stored.body_text], ["sent", "accepted", "applied", subject, body]);
    assert.ok(stored.applied_at);
    assert.deepEqual(stored.attachment_manifest.map(item => item.sha256), [hash(cvBytes).toString("hex"), hash(pdf).toString("hex")]);
    assert.deepEqual(stored.payload_sha256, hash(mailboxInbox.at(-1)));
    const [poll] = await followOns(active);
    assert.equal(poll.kind, "poll_thread");
    assert.equal(poll.payload.gmail_thread_id, stored.gmail_thread_id);
    assert.equal(stored.gmail_message_id, `message-${active.application}`);
  }
  assert.equal(fetchSend, 2);

  active = await queued("Previously Queued OJT Application", false, false, "Please submit proof of enrollment with your CV.");
  await send();
  assert.equal((await state(active)).workflow, "needs_review");
  assert.equal(fetchSend, 2);
  active = await queued("OJT Documents Without Approval", false, true);
  await send();
  assert.equal((await state(active)).workflow, "needs_review");
  assert.equal(fetchSend, 2);
  active = await queued("Approved OJT Documents", true, true);
  await send();
  const documentDelivery = await state(active);
  assert.equal(documentDelivery.workflow, "sent");
  assert.deepEqual(documentDelivery.attachment_manifest.map(item => item.kind), ["cv", "cover_letter", "ojt_document"]);
  assert.equal(documentDelivery.attachment_manifest[2].sha256, hash(active.attachment).toString("hex"));
  const audit = await admin.connect();
  try {
    await audit.query("begin");
    await audit.query("set local role ojt_api");
    await audit.query("select set_config('app.user_id',$1,true)", [active.user]);
    const { rows: [{ refs }] } = await audit.query("select app.sent_file_refs($1) as refs", [active.application]);
    assert.equal(refs.at(-1).sha256, documentDelivery.attachment_manifest[2].sha256);
    const { rows: [file] } = await audit.query("select * from app.authorize_drawer_file($1,$2,$3)",
      [active.application, refs.at(-1).file_id, actor]);
    assert.deepEqual(objects.get(file.object_key), active.attachment);
    assert.deepEqual(file.sha256, hash(active.attachment));
  } finally {
    await audit.query("rollback");
    audit.release();
  }

  replyKind = "unknown";
  active = await queued("Uncertain Intern", false);
  await send();
  assert.deepEqual([(await state(active)).workflow, (await state(active)).state], ["delivery_unknown", "unknown"]);
  assert.equal((await followOns(active))[0].kind, "reconcile");

  replyKind = "rejected";
  active = await queued("Rejected by Gmail Intern", false);
  await send();
  assert.deepEqual([(await state(active)).workflow, (await state(active)).state], ["needs_review", "nonaccepted"]);
  assert.equal((await state(active)).rejection_history[0].reason, "gmail_bad_request");

  active = await queued("Corrupt attachment Intern", true);
  objects.set(active.path, Buffer.alloc(pdf.length));
  await send();
  assert.equal((await state(active)).state, null);
  assert.equal((await state(active)).workflow, "needs_review");
  replyKind = "reauthentication";
  active = await queued("Expired Gmail Grant Intern", true);
  await send();
  assert.deepEqual([(await state(active)).workflow, (await state(active)).state], ["queued", "nonaccepted"]);
  assert.equal((await admin.query("select state from app.gmail_connections where id=$1", [active.mailbox])).rows[0].state, "reauth_required");
  assert.equal(fetchSend, 6);
  assert.equal(mailboxInbox.length, 3);
});
