import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import pg from "pg";
import { openConsent } from "../../server/dist/modules/job-ai/auto-apply.js";
import { leaseTransaction } from "../dist/queue/lease-transaction.js";

const fixture = (user) => new pg.Pool({ host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT),
  database: "ojt_permissions_fixture", user });
const digest = createHash("sha256").update("dispatch fixture bytes").digest();
const scope = "https://www.googleapis.com/auth/gmail.send";

test("quota windows follow midnight, DST, and a full transition day on a zone change", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const admin = fixture("ojt_fixture");
  context.after(() => admin.end());
  async function window(at, zone, start = null, end = null, priorZone = null) {
    const { rows } = await admin.query("select * from app.dispatch_quota_window($1,$2,$3,$4,$5)", [at, zone, start, end, priorZone]);
    return [rows[0].window_start.toISOString(), rows[0].window_end.toISOString(), rows[0].window_zone];
  }
  const start = "2026-12-04T16:00:00.000Z";
  const end = "2026-12-05T16:00:00.000Z";
  assert.deepEqual(await window("2026-12-05T15:59:59.999Z", "Asia/Manila"), [start, end, "Asia/Manila"]);
  assert.deepEqual(await window(end, "Asia/Manila", start, end, "Asia/Manila"), [end, "2026-12-06T16:00:00.000Z", "Asia/Manila"]);
  assert.deepEqual(await window("2026-03-08T13:00:00Z", "America/New_York"), [
    "2026-03-08T05:00:00.000Z", "2026-03-09T04:00:00.000Z", "America/New_York",
  ]);
  assert.deepEqual(await window("2026-11-01T13:00:00Z", "America/New_York"), [
    "2026-11-01T04:00:00.000Z", "2026-11-02T05:00:00.000Z", "America/New_York",
  ]);
  const transitionEnd = "2026-12-07T08:00:00.000Z";
  assert.deepEqual(await window("2026-12-05T15:59:59.999Z", "America/Los_Angeles", start, end, "Asia/Manila"),
    [start, end, "Asia/Manila"]);
  assert.deepEqual(await window(end, "America/Los_Angeles", start, end, "Asia/Manila"), [end, transitionEnd, "America/Los_Angeles"]);
  assert.deepEqual(await window(transitionEnd, "America/Los_Angeles", end, transitionEnd, "America/Los_Angeles"),
    [transitionEnd, "2026-12-08T08:00:00.000Z", "America/Los_Angeles"]);
});

test("leased PostgreSQL admission serializes quotas and preserves stagger and sealed intent", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const admin = fixture("ojt_fixture");
  const worker = fixture("ojt_dispatch_fixture");
  const dispatchFixture = await admin.connect();
  await dispatchFixture.query("select pg_advisory_lock(61205000600)");
  context.after(async () => {
    await dispatchFixture.query("select pg_advisory_unlock(61205000600)");
    dispatchFixture.release();
    await Promise.all([admin.end(), worker.end()]);
  });

  async function account(profileCap, ruleCap) {
    const owner = randomUUID(), mailbox = randomUUID(), rule = randomUUID(), cv = randomUUID();
    await admin.query("insert into auth.users(id) values($1)", [owner]);
    await admin.query("insert into app.profiles(user_id,daily_email_cap) values($1,$2)", [owner, profileCap]);
    await admin.query(`insert into app.gmail_connections(user_id,id,google_subject,mailbox_email,scopes,state,connected_at,
        token_ciphertext,wrapped_key,kms_key_ref,nonce,auth_tag,crypto_version)
      values($1,$2,$3,$4,array[$5],'connected',now(),$6,$6,'fixture-key',decode(repeat('aa',12),'hex'),
        decode(repeat('bb',16),'hex'),1)`, [owner, mailbox, `fixture-${owner}`, `${owner}@example.test`, scope, digest]);
    await admin.query(`insert into app.rules(user_id,id,name,mode,target_titles,daily_email_cap,request_digest)
      values($1,$2,'Dispatch fixture','auto_send',array['Intern'],$3,$4)`, [owner, rule, ruleCap, digest]);
    await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
        parse_state,extracted_text,structured_cv,parser_version)
      values($1::uuid,$2::uuid,'cv.pdf','application/pdf',concat($1::uuid,'/cv/',$2::uuid,'/original.pdf'),10,$3,$3,'ready','Fixture','{}','fixture')`,
    [owner, cv, digest]);
    return { owner, mailbox, rule, cv };
  }

  async function ready(binding, title) {
    const { owner, rule, cv } = binding;
    const [role] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,
      first_seen_at,last_seen_at) values($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now()) returning id`, [owner, title])).rows;
    const [source] = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,
      company,title,description,application_method,recruiter_email,cover_letter_required,instructions,content_sha256,
      first_seen_at,last_seen_at,availability) values($1,$2,'linkedin','fixture',$2::uuid::text,'Fixture Labs',$3,
      'Required skills: TypeScript','direct_email','careers@example.test',false,'{}',$4,now(),now(),'open') returning id`,
    [owner, role.id, title, digest])).rows;
    const snapshot = { content_hash: digest.toString("hex") };
    const [application] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,
      rule_id,rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
      values($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{"mode":"auto_send"}',$7,'{}','fixture',90,'queued') returning id`,
    [owner, role.id, title, rule, cv, source.id, snapshot])).rows;
    const [packet] = (await admin.query(`insert into app.drafts (user_id,application_id,revision,cv_version_id,source_id,source_snapshot,
      template_version,recipient,subject,body_text,portal_answers,claim_citations,created_by) values($1,$2,1,$3,$4,$5,
      'fixture','careers@example.test','Fixture application','Fixture message','[]','[]','worker') returning id`,
    [owner, application.id, cv, source.id, snapshot])).rows;
    const [updated] = (await admin.query("update app.applications set current_draft_id=$2 where id=$1 returning version", [application.id, packet.id])).rows;
    const [job] = (await admin.query(`insert into app.jobs (user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values($1,'dispatch',$2,$3,clock_timestamp()-interval '8 days',5) returning id`,
    [owner, application.id, { application_id: application.id, application_version: Number(updated.version), draft_id: packet.id }])).rows;
    const [files] = (await admin.query("select app.dispatch_artifacts($1,$2) as manifest", [owner, packet.id])).rows;
    return { ...binding, application: application.id, draft: packet.id, job: job.id, manifest: files.manifest };
  }

  async function claim(pool, item) {
    const [lease] = (await pool.query("select * from app.claim_job('dispatch',120)")).rows;
    assert.equal(lease.job_id, item.job);
    return lease;
  }
  const admit = (pool, lease, item, hash = digest) => leaseTransaction(pool, lease)(async db => (await db.query(
    "select app.admit_dispatch($1,1,$2::jsonb,$3) as result", [item.mailbox, JSON.stringify(item.manifest), hash],
  )).rows[0].result);
  const profile = async owner => (await admin.query("select * from app.profiles where user_id=$1", [owner])).rows[0];
  const job = async id => (await admin.query("select * from app.jobs where id=$1", [id])).rows[0];
  const dueNow = id => admin.query("update app.jobs set available_at=now()-interval '8 days' where id=$1", [id]);

  for (const [profileCap, ruleCap] of [[1, 5], [5, 1]]) {
    const binding = await account(profileCap, ruleCap);
    const first = await ready(binding, "Frontend Intern");
    const second = await ready(binding, "Backend Intern");
    const firstLease = await claim(worker, first);
    const secondLease = await claim(worker, second);
    const results = await Promise.all([admit(worker, firstLease, first), admit(worker, secondLease, second)]);
    assert.deepEqual(results.map(result => result.result).sort(), ["admitted", "deferred"]);
    const chosen = results[0].result === "admitted" ? first : second;
    const held = chosen === first ? second : first;
    const admitted = results.find(result => result.result === "admitted");
    const [sealed] = (await admin.query("select * from app.dispatches where user_id=$1", [binding.owner])).rows;
    const window = await profile(binding.owner);
    assert.equal(sealed.application_id, chosen.application);
    assert.equal(sealed.state, "in_flight");
    assert.match(admitted.rfc_message_id, /^<ojt-[0-9a-f-]+@applications\.ojt-job-hunter\.invalid>$/);
    assert.equal(window.version, "1");
    assert.equal(window.next_send_at.getTime() - sealed.handoff_at.getTime(), (300 + sealed.jitter_seconds) * 1000);
    const deferred = await job(held.job);
    assert.equal(deferred.attempts, 0);
    assert.equal(deferred.last_error_code, "daily_cap");
    assert.equal(deferred.available_at.getTime(), Math.max(window.quota_window_end.getTime(), window.next_send_at.getTime()));
    assert.equal((await admit(worker, chosen === first ? firstLease : secondLease, chosen)).result, "stale");
    await admin.query("update app.profiles set time_zone='America/Los_Angeles' where user_id=$1", [binding.owner]);
    await dueNow(held.job);
    assert.equal((await admit(worker, await claim(worker, held), held)).reason, "daily_cap");
    assert.deepEqual((await profile(binding.owner)).quota_window_end, window.quota_window_end);
  }

  for (const [profileCap, ruleCap] of [[0, 5], [5, 0]]) {
    const paused = await ready(await account(profileCap, ruleCap), "Paused Intern");
    assert.equal((await admit(worker, await claim(worker, paused), paused)).reason, "daily_cap");
    assert.equal((await job(paused.job)).attempts, 0);
    assert.equal((await admin.query("select from app.dispatches where user_id=$1", [paused.owner])).rowCount, 0);
  }

  const binding = await account(5, 5);
  const first = await ready(binding, "Platform Intern");
  const result = await admit(worker, await claim(worker, first), first);
  assert.equal(result.result, "admitted");
  const original = await profile(binding.owner);
  const next = await ready(binding, "Support Intern");
  const restarted = fixture("ojt_dispatch_fixture");
  try {
    const deferred = await admit(restarted, await claim(restarted, next), next);
    assert.equal(deferred.reason, "send_stagger");
    assert.equal(new Date(deferred.available_at).getTime(), original.next_send_at.getTime());
    assert.equal((await job(next.job)).attempts, 0);
  } finally { await restarted.end(); }

  async function requeueRejected(attempt) {
    await admin.query(`update app.dispatches set state='nonaccepted', rejection_history=rejection_history
      || jsonb_build_array(jsonb_build_object('attempt_no',$2::integer,'reason','fixture_rejection')) where id=$1`,
    [result.dispatch_id, attempt]);
    const [requeued] = (await admin.query("update app.applications set workflow='queued' where id=$1 returning version", [first.application])).rows;
    await admin.query(`update app.jobs set state='pending',lease_token=null,lease_until=null,available_at=now()-interval '8 days',
      payload=jsonb_set(payload,'{application_version}',to_jsonb($2::bigint)) where id=$1`, [first.job, requeued.version]);
  }
  await requeueRejected(1);
  await admin.query("update app.profiles set next_send_at=now()-interval '1 second' where user_id=$1", [binding.owner]);
  const retried = await admit(worker, await claim(worker, first), first);
  assert.deepEqual(retried, { ...result, attempt_no: 2 });

  await requeueRejected(2);
  const changed = await admit(worker, await claim(worker, first), first, Buffer.alloc(32));
  assert.deepEqual(changed, { result: "review", reason: "sealed_payload_changed" });
  const { rows: [sealed] } = await admin.query("select state,rfc_message_id,attempt_no from app.dispatches where id=$1", [result.dispatch_id]);
  assert.deepEqual(sealed, { state: "nonaccepted", rfc_message_id: result.rfc_message_id, attempt_no: 2 });

  const revised = await ready(await account(5, 5), "Revised Intern");
  await admin.query(`update app.opportunities o set requires_distinct_vacancy_review=true from app.applications a
    where a.id=$1 and o.id=a.opportunity_id`, [revised.application]);
  assert.equal((await admit(worker, await claim(worker, revised), revised)).reason, "distinct_vacancy_review");

  const scoped = await account(5, 5);
  const run = randomUUID();
  const consent = await openConsent(admin,run);
  async function scopedAttempt(title, mailbox = scoped.mailbox) {
    const item = await ready(scoped,title);
    const { rows: [version] } = await admin.query(
      "update app.applications set job_ai_run=$1 where id=$2 returning version", [run,item.application]);
    await admin.query(`update app.jobs set payload=jsonb_set(payload,'{application_version}',to_jsonb($1::bigint))
      where id=$2`, [version.version,item.job]);
    await admin.query(`insert into app.job_auto_intents
      (user_id,application_id,draft_id,run_id,source_version,daily_cap,backend_pid,mailbox_id,valid_until)
      values($1,$2,$3,$4,1,1,$5,$6,now()+interval '1 hour')`,
      [item.owner,item.application,item.draft,run,consent.pid,mailbox]);
    await admin.query("update app.profiles set next_send_at=now()-interval '1 second' where user_id=$1", [item.owner]);
    return admit(worker, await claim(worker,item),item);
  }
  try {
    await assert.rejects(scopedAttempt("Changed CV"), { code: "PJA01" });
    await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1",[scoped.owner,scoped.cv]);
    await assert.rejects(scopedAttempt("Mailbox changed", randomUUID()), { code: "PJA01" });
    assert.equal((await scopedAttempt("Part-time Web Developer")).result, "admitted");
    await assert.rejects(scopedAttempt("Shared cap"), { code: "PJA01" });
  } finally { await consent.close(); }
  await admin.query("update app.dispatches set state='nonaccepted' where user_id=$1", [scoped.owner]);
  await assert.rejects(scopedAttempt("After restart"), { code: "PJA01" });
});
