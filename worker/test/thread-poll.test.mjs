import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { readGmailThread } from "../dist/adapters/gmail-thread.js";
import { correlateThread, createThreadPollWorker } from "../dist/handlers/thread-poll-job.js";

const recruiter = "recruiter@example.test";
const candidate = "candidate@example.test";
const thread = "tracked-thread";
const now = new Date();
const asBody = value => ({ size: Buffer.byteLength(value), data: Buffer.from(value).toString("base64url") });
const observed = (gmail_message_id, overrides = {}) => ({ gmail_message_id, rfc_message_id: `<${gmail_message_id}@example.test>`,
  in_reply_to: [], references: [], sender: recruiter, recipients: [candidate], subject: "Re: Application", body_text: "Please reply.",
  provider_time: now.toISOString(), attachments: [], is_sent: false, automated: false, ...overrides });

test("Gmail thread reading strips remote HTML resources and keeps attachment metadata and unavailable bodies", async context => {
  const make = (id, payload, labelIds = ["INBOX"]) => ({ id, threadId: thread, internalDate: String(now.getTime()), labelIds, payload });
  const headers = [{ name: "From", value: `Hiring Team <${recruiter}>` }, { name: "To", value: candidate },
    { name: "Subject", value: "=?UTF-8?B?UmU6IFLDqXN1bcOp?=" }, { name: "In-Reply-To", value: "<application@example.test>" }];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${thread}?format=full`);
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, "Bearer fixture-token");
    return Response.json({ id: thread, messages: [make("html-reply", { mimeType: "multipart/mixed", headers, parts: [
      { mimeType: "text/html", body: asBody(`<p>Please send your <b>TOR</b>.</p><img src="https://tracking.example.test/pixel" alt="secret pixel">
        <script>doNotRender()</script><a href="https://tracking.example.test/link">instructions</a>`) },
      { mimeType: "application/pdf", filename: "Requirements.pdf", body: { size: 120, attachmentId: "private-attachment" } },
    ] }), make("missing-body", { mimeType: "text/plain", headers, body: { size: 200, attachmentId: "inaccessible-part" } }),
    make("automatic-reply", { mimeType: "text/plain", headers: [...headers, { name: "Auto-Submitted", value: "auto-replied" }],
      body: asBody("Out of office") }), make("unpublished-draft", { mimeType: "text/plain", headers, body: asBody("Draft") }, ["DRAFT"])] });
  });
  const [html, missing, auto] = await readGmailThread("fixture-token", thread);
  assert.equal(html.sender, recruiter);
  assert.equal(html.subject, "Re: Résumé");
  assert.match(html.body_text, /Please send your TOR\./);
  assert.doesNotMatch(html.body_text, /doNotRender|tracking\.example|secret pixel/);
  assert.deepEqual(html.in_reply_to, ["<application@example.test>"]);
  assert.deepEqual(html.attachments, [{ filename: "Requirements.pdf", media_type: "application/pdf", size_bytes: 120 }]);
  assert.equal(missing.body_text, null);
  assert.equal(auto.automated, true);
});

test("shared thread messages require unambiguous attribution and mailbox replies stay outbound", () => {
  const first = { dispatch_id: randomUUID(), message_id: "original-one", rfc_message_id: "<first@example.test>", sender: candidate,
    recipient: recruiter, subject: "Pinned first subject", body_text: "Pinned first body", accepted_at: now.toISOString(), attachments: [] };
  const second = { ...first, dispatch_id: randomUUID(), message_id: "original-two", rfc_message_id: "<second@example.test>" };
  const rows = correlateThread({ anchors: [first, second], mailbox_address: candidate, observed: [] }, [
    observed("original-one", { subject: "Edited by provider", is_sent: true }),
    observed("recruiter-reply", { in_reply_to: [first.rfc_message_id] }),
    observed("later-own", { is_sent: true, sender: "alias@example.test", in_reply_to: [second.rfc_message_id] }),
    observed("missing", { body_text: null, in_reply_to: [first.rfc_message_id] }),
    observed("ambiguous", { references: [first.rfc_message_id, second.rfc_message_id] }),
    observed("unrelated"),
  ]);
  assert.equal(rows.length, 5);
  assert.equal(rows.find(row => row.gmail_message_id === "original-one").subject, first.subject);
  assert.equal(rows.find(row => row.gmail_message_id === "recruiter-reply").dispatch_id, first.dispatch_id);
  assert.equal(rows.find(row => row.gmail_message_id === "recruiter-reply").requires_extraction, true);
  assert.equal(rows.find(row => row.gmail_message_id === "later-own").direction, "outbound");
  assert.equal(rows.find(row => row.gmail_message_id === "missing").requires_extraction, false);
});

test("polling an accepted thread is replay safe and preserves the last successful sync after revocation", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const configuration = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...configuration, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...configuration, user: "ojt_mail_poll_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID(), mailbox = randomUUID(), rule = randomUUID(), cv = randomUUID(), draft = randomUUID();
  const sender = `${owner}@example.test`;
  const digest = createHash("sha256").update("synthetic mailbox data").digest();
  await admin.query("insert into auth.users(id) values($1)", [owner]);
  await admin.query("insert into app.profiles(user_id) values($1)", [owner]);
  await admin.query(`insert into app.gmail_connections(user_id,id,google_subject,mailbox_email,scopes,state,connected_at,
    token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version) values($1,$2,$3,$4,
    array['https://www.googleapis.com/auth/gmail.readonly'],'connected',now(),$5,$5,'fixture',decode(repeat('aa',12),'hex'),
    decode(repeat('bb',16),'hex'),1)`, [owner, mailbox, owner, sender, digest]);
  await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Fixture',array['Intern'],$3)",
    [owner, rule, digest]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1::uuid,$2::uuid,'cv.pdf','application/pdf',concat($1::uuid,'/cv/',$2::uuid,'/original.pdf'),
    9,$3,$3,'ready','fixture','{}','fixture')`, [owner, cv, digest]);
  const [role] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
    values($1,'fixture labs','software intern','Fixture Labs','Software Intern',now(),now()) returning id`, [owner])).rows;
  const [source] = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,company,title,
    description,application_method,recruiter_email,instructions,content_sha256,first_seen_at,last_seen_at,availability)
    values($1,$2,'linkedin','fixture',$2::uuid::text,'Fixture Labs','Software Intern','Fixture','direct_email',$3,'{}',$4,now(),now(),'open') returning id`,
  [owner, role.id, recruiter, digest])).rows;
  const [application] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,
    rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,applied_at)
    values($1,$2,'fixture labs','software intern',$3,1,$4,$5,'{}','{}','{}','fixture',88,'sent',now()) returning id`,
  [owner, role.id, rule, cv, source.id])).rows;
  await admin.query(`insert into app.drafts(id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
    recipient,subject,body_text,portal_answers,claim_citations,created_by) values($1,$2,$3,1,$4,$5,'{}','fixture',$6,
    'Pinned subject','Pinned body','[]','[]','worker')`, [draft, owner, application.id, cv, source.id, recruiter]);
  const [dispatch] = (await admin.query(`insert into app.dispatches(user_id,application_id,draft_id,rule_id,gmail_connection_id,state,rfc_message_id,
    sender,recipient,subject,body_text,attachment_manifest,payload_sha256,attempt_no,handoff_at,charge_window_start,charge_window_end,
    charge_zone,jitter_seconds,gmail_message_id,gmail_thread_id,accepted_at) values($1,$2,$3,$4,$5,'accepted',$10,
    $6,$7,'Pinned subject','Pinned body','[]',$8,1,now(),now()-interval '1 minute',now()+interval '1 hour','Asia/Manila',20,'gmail-original',$9,now())
    returning id`, [owner, application.id, draft, rule, mailbox, sender, recruiter, digest, thread, `<${application.id}@example.test>`])).rows;
  await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
    values($1,'poll_thread','fixture-initial',$2,now()-interval '20 days',5)`, [owner,
    { application_id: application.id, dispatch_id: dispatch.id, gmail_connection_id: mailbox, gmail_thread_id: thread }]);
  let reads = 0;
  const poll = createThreadPollWorker(pool, { async read(_token, requestedThread) {
    assert.equal(requestedThread, thread);
    reads += 1;
    return [observed("gmail-original"), observed("recruiter-reply", { body_text: "Send your TOR." }),
      observed("later-sent", { sender, is_sent: true, recipients: [recruiter] }), observed("unavailable", { body_text: null }),
      observed("autoreply", { automated: true, body_text: "Out of office." })];
  } });
  const messages = async () => (await admin.query(`select gmail_message_id,direction,body_state,body_text,parse_state
    from app.thread_messages where application_id=$1 order by gmail_message_id`, [application.id])).rows;
  const report = async () => (await admin.query("select sync_status,last_sync_at from app.dispatches where id=$1", [dispatch.id])).rows[0];
  const runAgain = async () => {
    await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values($1,'poll_thread',$2,$3,now()-interval '20 days',5)`, [owner, randomUUID(),
      { application_id: application.id, dispatch_id: dispatch.id, gmail_connection_id: mailbox, gmail_thread_id: thread }]);
    return poll();
  };
  assert.equal(await poll(), true);
  const initial = await messages();
  assert.equal(initial.length, 5);
  assert.deepEqual(initial.map(item => [item.gmail_message_id, item.direction, item.body_state, item.parse_state]), [
    ["autoreply", "inbound", "complete", "skipped"], ["gmail-original", "outbound", "complete", "skipped"],
    ["later-sent", "outbound", "complete", "skipped"], ["recruiter-reply", "inbound", "complete", "pending"],
    ["unavailable", "inbound", "unavailable", "skipped"],
  ]);
  assert.equal(initial[1].body_text, "Pinned body");
  assert.equal((await report()).sync_status, "current");
  assert.equal((await admin.query(`select from app.jobs where user_id=$1 and kind='poll_thread' and state='pending'
    and available_at>now()+interval '4 minutes'`, [owner])).rowCount, 1);
  assert.equal(await runAgain(), true);
  assert.deepEqual(await messages(), initial);
  assert.equal((await admin.query("select from app.jobs where user_id=$1 and kind='extract_reply'", [owner])).rowCount, 1);
  const last = (await report()).last_sync_at;
  const [grant] = (await admin.query("select version,last_sync_at from app.gmail_connections where id=$1", [mailbox])).rows;
  assert.equal(grant.version, "1");
  assert.deepEqual(grant.last_sync_at, last);
  await admin.query(`update app.gmail_connections set state='disconnected',disconnected_at=now(),token_ciphertext=null,wrapped_key=null,
    kms_key_ref=null,nonce=null,auth_tag=null,crypto_version=null where id=$1`, [mailbox]);
  assert.equal(await runAgain(), true);
  assert.deepEqual(await report(), { sync_status: "unavailable", last_sync_at: last });
  assert.deepEqual(await messages(), initial);
  assert.equal(reads, 2);
});
