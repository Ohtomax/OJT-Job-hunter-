import { randomUUID, createHash } from "node:crypto";
import pg from "pg";
import { createCandidateTransaction } from "../../dist/integrations/candidate-transaction.js";

export const dbOptions = { skip: !process.env.OJT_JOB_AI_DB || !process.env.OJT_FIXTURE_PG_PORT };
export async function jobFixture(context) {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: process.env.OJT_JOB_AI_DB };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  const owner = randomUUID(), cv = randomUUID(), rule = randomUUID();
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const hash = createHash("sha256").update("example").digest();
  await admin.query("insert into app.profiles(user_id,full_name) values($1,'Alex Cruz')", [owner]);
  await admin.query("insert into app.local_workspace(workspace_id) values($1)", [owner]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1,$2,'cv.pdf','application/pdf',$3,12,$4,$4,'ready','fixture',$5,'fixture')`,
  [owner,cv,owner + "/cv/" + cv + "/original.pdf",hash,{ skills: [{ name: "React", reference: "r" }, { name: "PHP", reference: "p" }] }]);
  await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1",[owner,cv]);
  await admin.query(`insert into app.rules(user_id,id,name,mode,target_titles,request_digest)
    values($1,$2,'Contracts','auto_send',array['Developer'],$3)`, [owner,rule,hash]);
  const tx = createCandidateTransaction(pool);
  const transaction = fn => tx({ userId: owner }, fn);
  async function add(title, url, { portal = false, adapter = "licensed_test", flags = [], description } = {}) {
    const id = randomUUID(), job = randomUUID(), source = randomUUID(), draft = randomUUID();
    const email = "careers@example.test";
    const text = description ?? "Remote contract in the Philippines. Required skills: React. Email your CV to careers@example.test.";
    const instructions = portal ? {} : { recipient_excerpt: "Email your CV to " + email + ".", letter_format: null };
    await admin.query(`insert into app.opportunities(id,user_id,company_normalized,role_normalized,company,title,first_seen_at,last_seen_at)
      values($1,$2,'example',lower($3),'Example',$3,now(),now())`, [job,owner,title]);
    await admin.query(`insert into app.listing_sources(id,user_id,opportunity_id,platform,adapter_id,external_key,listing_url,
      company,title,description,location,work_mode,application_method,recruiter_email,portal_url,cover_letter_required,instructions,
      content_sha256,first_seen_at,last_seen_at,availability)
      values($1,$2,$3,'greenhouse',$4,$3::uuid::text,$5,'Example',$6,$7,'Philippines','remote',$8,$9,$10,false,$11,$12,now(),now(),'open')`,
    [source,owner,job,adapter,url,title,text,portal ? "external_portal":"direct_email",portal ? null:email,portal ? url:null,instructions,hash]);
    const snapshot = { id: source, title, company: "Example", content_hash: hash.toString("hex"),
      application_method: portal ? "external_portal":"direct_email" };
    await admin.query(`insert into app.applications(id,user_id,opportunity_id,company_normalized,role_normalized,rule_id,rule_version,
       cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
       values ($1,$2,$3,'example',lower($4),$5,1,$6,$7,$8,$9,$10,'fixture',90,'draft_pending')`,
    [id,owner,job,title,rule,cv,source,{mode:"auto_send"},snapshot,{empty_requirement_set:false}]);
    await admin.query(`insert into app.drafts(id,user_id,application_id,revision,cv_version_id,source_id,source_snapshot,
      template_version,recipient,subject,body_text,cover_letter_text,portal_answers,claim_citations,review_flags,created_by)
      values($1,$2,$3,1,$4,$5,$6,'fixture',$7,$8,$9,'Dear hiring team','[]','[]',$10,'worker')`,
    [draft,owner,id,cv,source,snapshot,portal ? null:email,portal ? null:"Application",portal ? null:"Hello",flags]);
    await admin.query("update app.applications set current_draft_id=$2,workflow=$3 where id=$1",
      [id,draft,portal ? "portal_ready" : "needs_review"]);
    return { id, job, source, draft };
  }
  return { owner, rule, cv, pool, admin, transaction, add };
}
