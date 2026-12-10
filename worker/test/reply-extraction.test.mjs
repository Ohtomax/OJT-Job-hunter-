import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { fixtureReply, prepareReply, validateReply } from "../dist/handlers/reply-evidence.js";
import { createReplyWorker } from "../dist/handlers/reply-extraction-job.js";

const replies = [
  ["We invite you to an interview.\nPlease send your TOR by Friday.", "interview_invite"],
  ["Please complete the coding assessment by 2027-01-10.", "assessment"],
  ["We will not be moving forward with your application.", "rejected"],
  ["Thank you. We received your application.", "replied"],
];

test("reply classifications and due dates require current, exact email evidence", async () => {
  for (const [body, expected] of replies) {
    const prompt = prepareReply(body);
    assert.equal(validateReply(prompt, await fixtureReply(prompt)).classification, expected);
  }
  const prompt = prepareReply("Thank you.\nPlease send your TOR by Friday.\nOn Monday the recruiter wrote:\nWe invite you to an interview.");
  assert.doesNotMatch(prompt.current_reply, /interview/);
  const extracted = validateReply(prompt, await fixtureReply(prompt));
  assert.deepEqual(extracted.actions.map(item => [item.kind, item.label, item.evidence_quote, item.due_text, item.local_date]),
    [["document", "TOR", "Please send your TOR by Friday.", "Friday", null]]);
  const fabricated = validateReply(prompt, { model_version: "fixture", decision: { outcome: "interview_invite", quote: "We invite you to an interview." },
    actions: [{ kind: "document", label: "Passport", quote: "Please send your TOR by Friday.", due_text: "Friday" }] });
  assert.equal(fabricated.state, "needs_review");
  assert.equal(fabricated.classification, null);
  assert.deepEqual(fabricated.actions, []);
  const exact = prepareReply("Please send your TOR by January 10, 2027.");
  const exactAction = validateReply(exact, await fixtureReply(exact)).actions[0];
  assert.equal(exactAction.local_date, "2027-01-10");
  const negated = prepareReply("Please do not send your TOR.");
  assert.equal(validateReply(negated, await fixtureReply(negated)).actions.length, 0);
});

test("reply extraction preserves completion and overrides while advancing the underlying outcome by provider time", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_reply_fixture", max: 20 });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID(), mailbox = randomUUID(), rule = randomUUID(), cv = randomUUID(), draft = randomUUID();
  const digest = createHash("sha256").update("synthetic reply fixture").digest();
  const sender = `${owner}@example.test`;
  const employer = "recruiter@example.test";
  await admin.query("insert into auth.users(id) values($1)", [owner]);
  await admin.query("insert into app.profiles(user_id,time_zone) values($1,'Asia/Manila')", [owner]);
  await admin.query(`insert into app.gmail_connections(user_id,id,google_subject,mailbox_email,scopes,state,connected_at,disconnected_at)
    values($1,$2,$3,$4,'{}','disconnected',now(),now())`, [owner, mailbox, owner, sender]);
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
  [owner, role.id, employer, digest])).rows;
  const [application] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,
    rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,derived_status,
    status_override,applied_at) values($1,$2,'fixture labs','software intern',$3,1,$4,$5,'{}','{}','{}','fixture',90,'sent','applied','withdrawn',now())
    returning id`, [owner, role.id, rule, cv, source.id])).rows;
  await admin.query(`insert into app.drafts(id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
    recipient,subject,body_text,portal_answers,claim_citations,created_by) values($1,$2,$3,1,$4,$5,'{}','fixture',$6,'Fixture','Fixture','[]','[]','worker')`,
  [draft, owner, application.id, cv, source.id, employer]);
  const [dispatch] = (await admin.query(`insert into app.dispatches(user_id,application_id,draft_id,rule_id,gmail_connection_id,state,rfc_message_id,
    sender,recipient,subject,body_text,attachment_manifest,payload_sha256,attempt_no,handoff_at,charge_window_start,charge_window_end,
    charge_zone,jitter_seconds,gmail_message_id,gmail_thread_id,accepted_at) values($1,$2,$3,$4,$5,'accepted',$9,$6,$7,'Fixture','Fixture','[]',$8,
    1,now(),now()-interval '5 minutes',now()+interval '1 hour','Asia/Manila',0,'sent','fixture-thread',now()) returning id`,
  [owner, application.id, draft, rule, mailbox, sender, employer, digest, `<${application.id}@example.test>`])).rows;

  const queue = id => admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
    values($1,'extract_reply',$2,$3,now()-interval '30 days',5)`, [owner, randomUUID(), { application_id: application.id, thread_message_id: id }]);
  async function fixtureMessage(suffix, text, offset, state = "pending") {
    const time = new Date(Date.now() + offset * 60_000);
    const [message] = (await admin.query(`insert into app.thread_messages(user_id,application_id,dispatch_id,gmail_connection_id,gmail_message_id,
      gmail_thread_id,direction,sender,recipients,subject,body_text,provider_time,attachments,body_state,parse_state)
      values($1,$2,$3,$4,$5,'fixture-thread','inbound',$6,array[$7],'Fixture response',$8,$9,'[]','complete',$10) returning id`,
    [owner, application.id, dispatch.id, mailbox, suffix, employer, sender, text, time, state])).rows;
    await queue(message.id);
    return message.id;
  }
  const state = async () => (await admin.query("select derived_status,status_override,status_message_id,last_reply_at from app.applications where id=$1",
    [application.id])).rows[0];
  const run = createReplyWorker(pool, fixtureReply);
  const interview = await fixtureMessage("invite", replies[0][0], -10);
  assert.equal(await run(), true);
  assert.equal((await state()).derived_status, "interview_invite");
  const [tor] = (await admin.query("select * from app.action_items where thread_message_id=$1", [interview])).rows;
  assert.deepEqual([tor.label, tor.evidence_quote, tor.due_text, tor.due_at], ["TOR", "Please send your TOR by Friday.", "Friday", null]);
  await admin.query("update app.action_items set done=true,completed_at=now() where id=$1", [tor.id]);
  await Promise.all(Array.from({ length: 20 }, () => queue(interview)));
  assert.ok((await Promise.all(Array.from({ length: 20 }, () => run()))).every(Boolean));
  assert.deepEqual((await admin.query("select id,done from app.action_items where thread_message_id=$1", [interview])).rows, [{ id: tor.id, done: true }]);

  await fixtureMessage("acknowledgment", replies[3][0], -5);
  await run();
  assert.equal((await state()).derived_status, "interview_invite");
  await fixtureMessage("older-rejection", replies[2][0], -20);
  await run();
  assert.equal((await state()).status_message_id, interview);

  const assessment = await fixtureMessage("assessment", replies[1][0], -3);
  await run();
  assert.equal((await state()).derived_status, "assessment");
  assert.equal((await state()).status_override, "withdrawn");
  assert.equal((await admin.query("select due_at from app.action_items where thread_message_id=$1", [assessment])).rows[0].due_at.toISOString(),
    "2027-01-10T15:59:59.999Z");

  const auto = await fixtureMessage("automated", "Out of office. Please send your TOR.", -2, "skipped");
  await run();
  assert.equal((await admin.query("select from app.action_items where thread_message_id=$1", [auto])).rowCount, 0);
  await fixtureMessage("newer-rejection", replies[2][0], -1);
  await run();
  assert.equal((await state()).derived_status, "rejected");
  assert.equal((await state()).status_override, "withdrawn");
});
