import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { buildApplicationMessage } from "../dist/adapters/application-message.js";
import { searchSentApplication } from "../dist/adapters/gmail-reconciliation.js";
import { createReconciliationWorker } from "../dist/handlers/reconcile-job.js";

const hash = bytes => createHash("sha256").update(bytes).digest();
const sender = "reconciliation@example.test";
const recipient = "careers@example.test";
const subject = "INTERN – Alex Cruz";
const body = "Thank you for reviewing my application.\n\nAlex Cruz";
const cv = Buffer.from("%PDF-1.7\nsynthetic CV\n%%EOF");
const ojtDocument = Buffer.from("%PDF-1.7\nsynthetic OJT document\n%%EOF");
const mid = app => `<ojt-${app}@applications.ojt-job-hunter.invalid>`;

function rawFixture(expected) {
  const mime = buildApplicationMessage({ from: expected.sender, to: expected.recipient, subject: expected.subject,
    text: expected.body, messageId: expected.message_id, draftCreatedAt: expected.handoff_at,
    attachments: expected.artifacts.map((artifact, index) => ({ artifact, contents: index === 0 ? cv : ojtDocument })) });
  return Buffer.concat([Buffer.from("X-Received: fixture mailbox\r\n"), mime]).toString("base64url");
}

test("Sent search requires an exhaustive unique result and authenticates message headers, body and attachment digests", async context => {
  const stamp = new Date();
  const expected = { message_id: mid(randomUUID()), sender, recipient, subject, body, handoff_at: stamp.toISOString(), artifacts: [
    { kind: "cv", file_id: randomUUID(), filename: "Résumé.pdf", sha256: hash(cv).toString("hex"), size_bytes: cv.length, media_type: "application/pdf" },
    { kind: "ojt_document", file_id: randomUUID(), filename: "Endorsement.pdf", sha256: hash(ojtDocument).toString("hex"),
      size_bytes: ojtDocument.length, media_type: "application/pdf" },
  ] };
  let outcome = "duplicate";
  let gets = 0;
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method ?? "GET", "GET");
    assert.equal(options.redirect, "error");
    const request = new URL(url);
    if (request.pathname.endsWith("/messages")) {
      assert.equal(request.searchParams.get("q"), `rfc822msgid:${expected.message_id}`);
      assert.equal(request.searchParams.get("labelIds"), "SENT");
      const first = { id: "fixture-id", threadId: "fixture-thread" };
      if (outcome === "duplicate") return Response.json({ messages: [first, { ...first, id: "fixture-duplicate" }] });
      if (outcome === "paged") return Response.json({ messages: [first], nextPageToken: "next" });
      if (outcome === "empty") return Response.json({});
      return Response.json({ messages: [first] });
    }
    gets += 1;
    assert.equal(request.searchParams.get("format"), "raw");
    return Response.json({ id: "fixture-id", threadId: "fixture-thread", labelIds: ["SENT"], internalDate: String(stamp.getTime()),
      raw: rawFixture(outcome === "wrong-recipient" ? { ...expected, recipient: "other@example.test" } : expected) });
  });
  for (const [mode, result] of [["duplicate", "sent_conflict"], ["paged", "sent_conflict"], ["empty", "sent_not_found"],
    ["wrong-recipient", "sent_conflict"]]) {
    outcome = mode;
    assert.deepEqual(await searchSentApplication("synthetic-token", expected), { result });
  }
  assert.equal(gets, 1);
  outcome = "verified";
  const confirmed = await searchSentApplication("synthetic-token", expected);
  assert.deepEqual(confirmed, { result: "verified", messageId: "fixture-id", threadId: "fixture-thread", acceptedAt: stamp });
  assert.equal((await searchSentApplication("synthetic-token", { ...expected,
    artifacts: [expected.artifacts[0], { ...expected.artifacts[1], sha256: "0".repeat(64) }],
  })).result, "sent_conflict");
});

test("expired handoffs enter read-only reconciliation and only the matched Gmail receipt records sent", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const configuration = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...configuration, user: "ojt_fixture" });
  const worker = new pg.Pool({ ...configuration, user: "ojt_reconcile_fixture" });
  context.after(() => Promise.all([admin.end(), worker.end()]));
  const fromInbox = new Map();
  const observations = [];
  const stamp = new Date(Date.now() - 10_000);
  const reconcile = createReconciliationWorker(worker, { search: searchSentApplication });
  await reconcile.recover();

  async function crashed(name, outcome, expiredLastAttempt = false) {
    const owner = randomUUID(), mailbox = randomUUID(), rule = randomUUID(), cvId = randomUUID();
    const draft = randomUUID(), dispatch = randomUUID(), claim = randomUUID();
    const senderAddress = `${owner}@example.test`;
    const cvHash = hash(cv);
    const path = `${owner}/cv/${cvId}/original.pdf`;
    const files = [{ kind: "cv", file_id: cvId, object_key: path, filename: "Résumé.pdf", media_type: "application/pdf",
      size_bytes: cv.length, sha256: cvHash.toString("hex") }];
    await admin.query("insert into auth.users(id) values($1)", [owner]);
    await admin.query("insert into app.profiles(user_id) values($1)", [owner]);
    await admin.query(`insert into app.gmail_connections(user_id,id,google_subject,mailbox_email,scopes,state,connected_at,
      token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version) values($1,$2,$3,$4,
      array['https://www.googleapis.com/auth/gmail.readonly'],'connected',now(),$5,$5,'fixture',decode(repeat('aa',12),'hex'),
      decode(repeat('bb',16),'hex'),1)`, [owner, mailbox, owner, senderAddress, cvHash]);
    await admin.query(`insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Fixture',array['Intern'],$3)`, [owner, rule, cvHash]);
    await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
      parse_state,extracted_text,structured_cv,parser_version) values($1,$2,'Résumé.pdf','application/pdf',$3,$4,$5,$5,'ready','fixture','{}','fixture')`,
    [owner, cvId, path, cv.length, cvHash]);
    const [opportunity] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      values($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now()) returning id`, [owner, name])).rows;
    const [source] = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,company,title,
      description,application_method,recruiter_email,cover_letter_required,instructions,content_sha256,first_seen_at,last_seen_at,availability)
      values($1,$2,'linkedin','fixture',$2::uuid::text,'Fixture Labs',$3,'Fixture posting','direct_email',$4,false,'{}',$5,now(),now(),'open') returning id`,
    [owner, opportunity.id, name, recipient, cvHash])).rows;
    const [app] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,
      cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
      values($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{}','{}','{}','fixture',80,'sending') returning id`, [owner, opportunity.id, name, rule, cvId, source.id])).rows;
    await admin.query(`insert into app.drafts(id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
      recipient,subject,body_text,portal_answers,claim_citations,created_by) values($1,$2,$3,1,$4,$5,'{}','fixture',$6,$7,$8,'[]','[]','worker')`,
    [draft, owner, app.id, cvId, source.id, recipient, subject, body]);
    await admin.query(`insert into app.dispatches(id,user_id,application_id,draft_id,rule_id,gmail_connection_id,state,rfc_message_id,
      sender,recipient,subject,body_text,attachment_manifest,payload_sha256,attempt_no,handoff_at,charge_window_start,charge_window_end,charge_zone,jitter_seconds)
      values($1,$2,$3,$4,$5,$6,'in_flight',$7,$8,$9,$10,$11,$12::jsonb,$13,1,$14,$14::timestamptz-interval '1 hour',
        $14::timestamptz+interval '1 hour','Asia/Manila',20)`, [dispatch, owner, app.id, draft, rule, mailbox, mid(app.id), senderAddress,
      recipient, subject, body, JSON.stringify(files), cvHash, stamp]);
    await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts,attempts,state,lease_token,lease_until,finished_at)
      values($1,'dispatch',$2,$3,now(),1,1,$4,$5,case when $4='running' then now()-interval '3 seconds' end,
        case when $4='dead' then now() end)`, [owner, app.id, { application_id: app.id, draft_id: draft,
      handoff_id: dispatch, handoff_attempt: 1, handoff_claim: claim }, expiredLastAttempt ? "dead" : "running", expiredLastAttempt ? null : claim]);
    const item = { owner, appId: app.id, dispatch, message_id: mid(app.id), sender: senderAddress, recipient, subject, body,
      handoff_at: stamp.toISOString(), artifacts: files, outcome };
    fromInbox.set(item.message_id, item);
    return item;
  }

  const before = await crashed("Before Provider Intern", "empty");
  const after = await crashed("After Provider Intern", "verified", true);
  const conflict = await crashed("Conflicting Evidence Intern", "conflict");
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(options.method ?? "GET", "GET");
    const request = new URL(url);
    if (request.pathname.endsWith("/messages")) {
      const item = fromInbox.get(request.searchParams.get("q").slice("rfc822msgid:".length));
      observations.push(item.appId);
      if (item.outcome === "empty") return Response.json({});
      const first = { id: item.appId, threadId: `thread-${item.appId}` };
      return Response.json({ messages: item.outcome === "conflict" ? [first, { ...first, id: "conflicting-id" }] : [first] });
    }
    const item = [...fromInbox.values()].find(entry => request.pathname.endsWith(entry.appId));
    return Response.json({ id: item.appId, threadId: `thread-${item.appId}`, internalDate: String(stamp.getTime()),
      labelIds: ["SENT"], raw: rawFixture(item) });
  });
  assert.equal(await reconcile.recover(), 3);
  assert.equal(await reconcile.recover(), 0);
  const appState = async item => (await admin.query(`select a.workflow,a.applied_at,d.state,d.gmail_message_id,d.charge_window_start,
      d.last_error_code,d.last_reconciled_at from app.applications a join app.dispatches d on d.application_id=a.id where a.id=$1`, [item.appId])).rows[0];
  for (const item of [before, after, conflict]) assert.equal((await appState(item)).workflow, "delivery_unknown");
  const charge = (await appState(before)).charge_window_start;
  await admin.query(`update app.jobs set available_at=now()-interval '15 days' where kind='reconcile' and user_id=any($1::uuid[])`,
    [[before.owner, after.owner, conflict.owner]]);
  for (let index = 0; index < 3; index += 1) assert.equal(await reconcile.runOne(), true);
  assert.equal(new Set(observations).size, 3);
  assert.deepEqual([(await appState(before)).workflow, (await appState(before)).last_error_code], ["delivery_unknown", "sent_not_found"]);
  assert.deepEqual((await appState(before)).charge_window_start, charge);
  assert.deepEqual([(await appState(conflict)).workflow, (await appState(conflict)).last_error_code], ["delivery_unknown", "sent_conflict"]);
  const receipt = await appState(after);
  assert.deepEqual([receipt.workflow, receipt.state, receipt.gmail_message_id], ["sent", "accepted", after.appId]);
  assert.equal(receipt.applied_at.getTime(), stamp.getTime());
  const { rows } = await admin.query(`select kind,state from app.jobs where user_id=$1 order by kind`, [after.owner]);
  assert.deepEqual(rows, [{ kind: "dispatch", state: "succeeded" }, { kind: "poll_thread", state: "pending" }, { kind: "reconcile", state: "succeeded" }]);
});
