import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";

test("drawer preserves accepted content and files, pages replies, and authorizes only referenced files", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const owner = randomUUID(), other = randomUUID(), actor = randomUUID();
  const mailbox = randomUUID(), rule = randomUUID(), cv = randomUUID(), replacement = randomUUID(), draft = randomUUID();
  const file = Buffer.from("original synthetic CV");
  const digest = createHash("sha256").update(file).digest();
  const path = `${owner}/cv/${cv}/original.pdf`;
  const letter = Buffer.from("synthetic letter PDF");
  const letterDigest = createHash("sha256").update(letter).digest();
  const sender = "candidate@example.test", employer = "recruiter@example.test";
  await admin.query("insert into auth.users(id) values($1),($2),($3)", [owner, other, actor]);
  await admin.query("insert into app.profiles(user_id,time_zone) values($1,'Asia/Manila'),($2,'Asia/Manila')", [owner, other]);
  await admin.query(`insert into app.gmail_connections(user_id,id,google_subject,mailbox_email,scopes,state,connected_at,disconnected_at)
    values($1,$2,$3,$4,'{}','disconnected',now(),now())`, [owner, mailbox, owner, sender]);
  await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Fixture',array['Intern'],$3)",
    [owner, rule, digest]);
  for (const [version, filename] of [[cv, "original-cv.pdf"], [replacement, "replacement-cv.pdf"]]) {
    await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
      parse_state,extracted_text,structured_cv,parser_version) values($1,$2,$3,'application/pdf',$4,$5,$6,$7,'ready','fixture','{}','fixture')`,
    [owner, version, filename, `${owner}/cv/${version}/original.pdf`, file.length, digest, createHash("sha256").update(filename).digest()]);
  }
  await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1", [owner, replacement]);
  async function application(title, revised, workflow) {
    const [role] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,company,title,
      first_seen_at,last_seen_at,requires_distinct_vacancy_review) values($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now(),$3)
      returning id`, [owner, title, revised])).rows;
    const [source] = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,company,title,
      description,application_method,recruiter_email,instructions,content_sha256,first_seen_at,last_seen_at,availability,is_current)
      values($1,$2,'linkedin','fixture','same-post','Fixture Labs',$3,'Fixture','direct_email',$4,'{}',$5,now(),now(),'open',$6) returning id`,
    [owner, role.id, title, employer, digest, revised])).rows;
    const [app] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,rule_id,
      rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow,derived_status,
      applied_at) values($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{}','{}','{}','fixture',90,$7,'applied',now()) returning id`,
    [owner, role.id, title, rule, cv, source.id, workflow])).rows;
    return { id: app.id, source: source.id };
  }
  const prior = await application("Prior Intern", false, "portal_submitted");
  const app = await application("New Intern", true, "sent");
  const letterPath = `${owner}/applications/${app.id}/drafts/${draft}/cover-letter.pdf`;
  await admin.query(`insert into app.drafts(id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,template_version,
    recipient,subject,body_text,cover_letter_text,portal_answers,claim_citations,created_by,letter_object_key,letter_filename,letter_sha256,letter_size)
    values($1,$2,$3,1,$4,$5,'{}','fixture',$6,'Original subject','Original body','Original letter','[]','[]','worker',$7,'letter.pdf',$8,$9)`,
  [draft, owner, app.id, cv, app.source, employer, letterPath, letterDigest, letter.length]);
  await admin.query("update app.applications set current_draft_id=$2 where id=$1", [app.id, draft]);
  const manifest = [
    { kind: "cv", file_id: cv, object_key: path, filename: "original-cv.pdf", media_type: "application/pdf",
      size_bytes: file.length, sha256: digest.toString("hex") },
    { kind: "cover_letter", file_id: draft, object_key: letterPath, filename: "letter.pdf", media_type: "application/pdf",
      size_bytes: letter.length, sha256: letterDigest.toString("hex") },
  ];
  const [dispatch] = (await admin.query(`insert into app.dispatches(user_id,application_id,draft_id,rule_id,gmail_connection_id,state,rfc_message_id,
    sender,recipient,subject,body_text,cover_letter_text,attachment_manifest,payload_sha256,attempt_no,handoff_at,charge_window_start,charge_window_end,
    charge_zone,jitter_seconds,gmail_message_id,gmail_thread_id,accepted_at,sync_status,last_sync_at)
    values($1,$2,$3,$4,$5,'accepted',$6,$7,$8,'Exact sent subject','Exact sent body','Exact sent letter',$9,$10,1,
      now(),now()-interval '5 minutes',now()+interval '1 hour','Asia/Manila',0,'sent','thread',now(),'unavailable','2026-12-04T12:00Z') returning id`,
  [owner, app.id, draft, rule, mailbox, `<${app.id}@example.test>`, sender, employer, JSON.stringify(manifest), digest])).rows;
  for (const [gmailId, time] of [["reply-b", "2026-12-04T10:00:00.000001Z"], ["reply-c", "2026-12-04T10:00:00.000003Z"],
    ["reply-a", "2026-12-04T10:00:00.000001Z"]]) {
    const [message] = (await admin.query(`insert into app.thread_messages(user_id,application_id,dispatch_id,gmail_connection_id,gmail_message_id,
      gmail_thread_id,direction,sender,recipients,subject,body_text,provider_time,attachments,body_state,parse_state)
      values($1,$2,$3,$4,$5,'thread','inbound',$6,array[$7],'Please reply','Please send your TOR.',$8,'[]','complete','complete') returning id`,
    [owner, app.id, dispatch.id, mailbox, gmailId, employer, sender, time])).rows;
    if (gmailId === "reply-a") await admin.query(`insert into app.action_items(user_id,application_id,thread_message_id,item_key,kind,label,evidence_quote)
      values($1,$2,$3,'tor','document','TOR','Please send your TOR.')`, [owner, app.id, message.id]);
  }

  let corrupt = false;
  const signed = [];
  const web = createApp({ pool, webOrigin: "http://localhost:5173", rateStore: { retryAfter: async () => 0 },
    authenticate: async token => ({ userId: token === "ey.a.b" ? owner : other }), cvStorage: async () => ({ id: actor,
      async download(key, size) {
        const grant = await admin.query(`select 1 from app.storage_grants where user_id=$1 and service_auth_uid=$2 and object_key=$3
          and operation='read' and expires_at>now()`, [owner, actor, key]);
        assert.ok(grant.rowCount);
        assert.equal(size, key === path ? file.length : letter.length);
        return corrupt ? Buffer.alloc(size) : key === path ? file : letter;
      },
      async signDownload(key, seconds) { signed.push([key, seconds]); return "https://storage.example.test/signed"; },
    }) });
  const listener = web.listen(0, "127.0.0.1");
  context.after(async () => {
    await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
    await Promise.all([admin.end(), pool.end()]);
  });
  await once(listener, "listening");
  async function get(suffix, token = "ey.a.b") {
    const response = await fetch(`http://127.0.0.1:${listener.address().port}/api/v1/applications/${suffix}`,
      { headers: { Authorization: `Bearer ${token}` } });
    return { status: response.status, data: await response.json() };
  }

  const page = await get(`${app.id}?message_limit=1`);
  assert.equal(page.status, 200, JSON.stringify(page.data));
  assert.equal(page.data.sent.body, "Exact sent body");
  assert.equal(page.data.sent.cover_letter, "Exact sent letter");
  assert.equal(page.data.draft.body, "Original body");
  assert.equal(page.data.sent.cv_version_id, cv);
  assert.deepEqual(page.data.sent.files.map(({ file_id, filename }) => [file_id, filename]), [[cv, "original-cv.pdf"], [draft, "letter.pdf"]]);
  assert.ok(!JSON.stringify(page.data).includes("object_key"));
  assert.equal(page.data.action_items[0].source_message_id, "reply-a");
  assert.equal(page.data.action_items[0].source_quote, "Please send your TOR.");
  assert.equal(page.data.sync_status, "unavailable");
  assert.ok(page.data.last_sync_at.startsWith("2026-12-04T12:00:"));
  assert.equal(page.data.prior_applications[0].id, prior.id);
  assert.deepEqual(page.data.messages.map(message => message.gmail_message_id), ["reply-a"]);
  const following = await get(`${app.id}?message_limit=2&message_cursor=${page.data.next_message_cursor}`);
  assert.deepEqual(following.data.messages.map(message => message.gmail_message_id), ["reply-b", "reply-c"]);
  assert.equal(following.data.next_message_cursor, null);
  assert.equal((await get(`${prior.id}?message_cursor=${page.data.next_message_cursor}`)).status, 400);
  assert.equal((await get(`${app.id}?message_limit=0`)).status, 400);
  assert.equal((await get(app.id, "ey.b.c")).status, 404);
  const portal = await get(prior.id);
  assert.deepEqual([portal.data.sent, portal.data.sync_status, portal.data.last_sync_at], [null, "pending", null]);
  assert.equal((await get(`${app.id}/files/${replacement}`)).status, 404);
  assert.equal((await get(`${prior.id}/files/${cv}`)).status, 404);
  assert.equal((await get(`${app.id}/files/${cv}`, "ey.b.c")).status, 404);
  for (const id of [cv, draft]) {
    const download = await get(`${app.id}/files/${id}`);
    assert.equal(download.status, 200, JSON.stringify(download.data));
    assert.equal(download.data.url, "https://storage.example.test/signed");
    assert.ok(Date.parse(download.data.expires_at) > Date.now() + 290_000 && Date.parse(download.data.expires_at) <= Date.now() + 300_000);
  }
  corrupt = true;
  const failure = await get(`${app.id}/files/${cv}`);
  assert.equal(failure.status, 503);
  assert.equal(failure.data.error.code, "artifact_unavailable");
  assert.deepEqual(signed, [[path, 300], [letterPath, 300]]);
});
