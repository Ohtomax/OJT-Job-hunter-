import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { qualifyOpportunity } from "@ojt-job-hunter/domain";
import pg from "pg";
import { createQualificationWorker } from "../dist/handlers/qualification-job.js";
import { leaseTransaction } from "../dist/queue/lease-transaction.js";

const now = new Date("2026-12-05T00:00:00Z");
const cv = {
  skills: [{ name: "C++", reference: "page 1, line 2" }, { name: "PostgreSQL", reference: "page 1, line 2" }],
  projects: [{ title: "Tracker", description: "Built in TypeScript.", reference: "page 1, line 5" }],
  experience: [],
};
const rule = {
  id: "00000000-0000-4000-8000-000000000001", version: "1", name: "Internships", enabled: true,
  mode: "approval_queue", target_titles: ["Engineer Intern"], required_keywords: ["PostgreSQL"], excluded_keywords: ["unpaid"],
  locations: ["Metro Manila"], work_modes: ["remote"], min_match_score: 75, daily_email_cap: 5,
  created_at: "2026-12-04T00:00:00.000000Z",
};
const posting = {
  id: "00000000-0000-4000-8000-000000000003", version: "1", title: "Software Engineer Intern", company: "Fixture Labs",
  platform: "linkedin", listing_url: "https://jobs.example.test/role", application_method: "direct_email",
  recruiter_email: "careers@example.test", portal_url: null, subject_template: null, cover_letter_required: false,
  description: "Required skills: TypeScript, PostgreSQL, C++, C\nPreferred skills:\n- Python",
  location: "Metro Manila", work_mode: "remote", instructions: {}, content_hash: "00".repeat(32),
  is_current: true, availability: "open", expires_at: null, last_seen_at: "2026-12-04T00:00:00.000123Z",
};

test("hard filters use whole phrases, reject missing location and work mode, and skip ineligible observations", () => {
  const rejected = [
    { title: "Software Engineer Internship" }, { description: `${posting.description}\nUNPAID placement` },
    { description: "Required skills: TypeScript" }, { location: null }, { location: "Cebu" }, { work_mode: null },
    { is_current: false }, { availability: "closed" }, { expires_at: now },
  ];
  for (const patch of rejected) assert.equal(qualifyOpportunity([rule], [{ ...posting, ...patch }], cv, now), null);
  assert.equal(qualifyOpportunity([{ ...rule, enabled: false }], [posting], cv, now), null);
  assert.ok(qualifyOpportunity([rule], [{ ...posting, location: "Ｍetro-Manila", description: `${posting.description}\nunpaidness` }], cv, now));
});

test("score at the threshold retains grounded evidence and keeps C, C++ and C# distinct", () => {
  const match = qualifyOpportunity([rule], [posting], cv, now);
  assert.equal(match.score, 75);
  assert.deepEqual(match.evidence.distinct_requirements.map(item => [item.identifier, item.cv_kind]), [
    ["typescript", "project"], ["postgresql", "skill"], ["c++", "skill"], ["c", null],
  ]);
  assert.equal(qualifyOpportunity([{ ...rule, min_match_score: 76 }], [posting], cv, now), null);
  const declared = { ...posting, description: "Proficiency in C# is required.\nWe use PostgreSQL.", instructions: {
    requirements: [{ skill: "C++", excerpt: "injected evidence for C++" }],
  } };
  const changed = qualifyOpportunity([{ ...rule, min_match_score: 0 }], [declared], cv, now);
  assert.deepEqual(changed.evidence.distinct_requirements.map(item => item.identifier), ["c#"]);
  assert.equal(changed.score, 0);
  const empty = qualifyOpportunity([{ ...rule, min_match_score: 0 }], [{ ...posting, description: "PostgreSQL" }], cv, now);
  assert.equal(empty.evidence.empty_requirement_set, true);
  assert.equal(empty.score, 0);
});

const webCv = { skills: [{ name: "React", reference: "line 1" }, { name: "TypeScript", reference: "line 2" }],
  projects: [], experience: [] };
const scorePosting = (description, candidate = webCv, minimum = 0) =>
  qualifyOpportunity([{ ...rule, required_keywords: [], min_match_score: minimum }], [{ ...posting, description }], candidate, now);

test("explicit skill lists retain independent references and the same denominator for different CVs", () => {
  for (const description of [
    "Required skills: React and TypeScript.",
    "Required skills:\n- React and TypeScript",
    "Requirements include React and TypeScript.",
    "Qualifications: Proficiency in React and TypeScript.",
    "Requirements: React and TypeScript. Email applications to hiring@example.test.",
    "Requirements\n* React\n* TypeScript",
    "Qualifications:\n1. Proficiency in React and TypeScript.",
    "Ideal Candidate Qualifications:\n* Education: Bachelor’s degree\n* Experience:\n* 2+ years building web apps\n"
      + "* Technical Skills:\n* Programming Languages:\n* Strong proficiency in React and TypeScript.\n"
      + "* Working experience with PHP is a strong plus.",
    "Required\n• Hands-on experience with React and TypeScript.",
  ]) {
    const full = scorePosting(description);
    assert.equal(full.score, 100, description);
    assert.equal(full.evidence.extraction_version, "cited-requirements-v2");
    assert.deepEqual(full.evidence.distinct_requirements.map(item => [item.identifier, item.cv_reference]),
      [["react", "line 1"], ["typescript", "line 2"]]);
    assert.ok(full.evidence.distinct_requirements.every(item => description.includes(item.excerpt)));
    const partial = { ...webCv, skills: webCv.skills.slice(0, 1) };
    assert.equal(scorePosting(description, partial).score, 50);
    assert.equal(scorePosting(description, partial, 70), null);
  }
  const mixed = scorePosting("Required tools: React, TypeScript, and PostgreSQL.\nRequired skills: REACT");
  assert.equal(mixed.score, 66);
  assert.equal(mixed.evidence.missing, 1);
  assert.deepEqual(mixed.evidence.distinct_requirements.map(r => r.identifier), ["react", "typescript", "postgresql"]);
  const punctuation = scorePosting("Requirements:\n- Node.js, .NET, C++ and C#.");
  assert.deepEqual(punctuation.evidence.distinct_requirements.map(r => r.identifier), ["node.js", ".net", "c++", "c#"]);
  const phrases = scorePosting("Required skills:\n- machine learning\n- relational databases");
  assert.deepEqual(phrases.evidence.distinct_requirements.map(r => r.identifier), ["machine learning", "relational databases"]);
});

test("optional skills, duties, alternatives and unrelated sections do not become requirements", () => {
  for (const description of [
    "Preferred Qualifications:\n* Strong proficiency in React and TypeScript.",
    "Requirements:\n- React or TypeScript\n- No experience with TypeScript required.",
    "Qualifications:\n- Experience with React is a plus.\n- Familiarity with TypeScript preferred.",
    "Requirements:\n- Experience with tools such as React and TypeScript.",
    "Requirements:\nResponsibilities\n- React and TypeScript",
    "Required skills:\nNice to have:\n- React and TypeScript",
    "Requirements:\n- Build and maintain React websites.",
    "Requirements: Build and maintain React websites.",
    "Requirements:\n- Experience with React / Svelte, and with designing and consuming APIs.",
    "Required Tech Skills: Proven experience as a Java Developer with a strong foundation in object-oriented programming.",
    "Requirements:\n* Technical Skills:\n* Develop and maintain web apps using React.",
    "Preferred Qualifications:\n* Technical Skills:\n- React",
    "Requirements:\n- Proficiency in React is not required.",
    "About the team:\n* Strong proficiency in React and TypeScript.",
  ]) assert.equal(scorePosting(description).evidence.empty_requirement_set, true, description);
  const section = scorePosting("Requirements:\n- React\nPreferred Qualifications:\n- Python\nBenefits:\n- Insurance");
  assert.deepEqual(section.evidence.distinct_requirements.map(r => r.identifier), ["react"]);
});

test("winning rule and source are deterministic regardless of input order", () => {
  const portal = { ...posting, id: "00000000-0000-4000-8000-000000000001", application_method: "external_portal",
    last_seen_at: "2026-12-04T00:00:00.000200Z" };
  const older = { ...posting, id: "00000000-0000-4000-8000-000000000002", last_seen_at: "2026-12-04T00:00:00.000122Z" };
  const rule2 = { ...rule, id: "00000000-0000-4000-8000-000000000002" };
  const newerRule = { ...rule, id: "00000000-0000-4000-8000-000000000000", created_at: "2026-12-04T00:00:00.000001Z" };
  const chosen = qualifyOpportunity([newerRule, rule2, rule], [portal, older, posting], cv, now);
  assert.equal(chosen.rule.id, rule.id);
  assert.equal(chosen.source.id, posting.id);
  assert.deepEqual(qualifyOpportunity([rule, rule2, newerRule], [posting, older, portal], cv, now), chosen);
  assert.equal(qualifyOpportunity([rule], [posting, { ...older, last_seen_at: posting.last_seen_at }], cv, now).source.id, older.id);
});

test("duplicate board observations produce one frozen application and packet, with review holds for revised or unusable postings", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_discovery_worker_fixture", max: 20 });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID();
  const cvId = randomUUID();
  const inactiveCv = randomUUID();
  await admin.query("insert into auth.users(id) values ($1)", [owner]);
  await admin.query("insert into app.profiles(user_id) values ($1)", [owner]);
  for (const id of [cvId, inactiveCv]) {
    await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,
        request_digest,parse_state,extracted_text,structured_cv,parser_version)
      values ($1::uuid,$2::uuid,'cv.pdf','application/pdf',$1::uuid::text||'/cv/'||$2::uuid::text||'/original.pdf',
        1,decode(repeat('ab',32),'hex'),decode(repeat('ab',32),'hex'),'ready','Fixture',$3,'fixture-parser')`, [owner, id, cv]);
  }
  await admin.query("update app.profiles set active_cv_version_id=$2 where user_id=$1", [owner, cvId]);
  await admin.query(`insert into app.rules(user_id,id,name,mode,target_titles,min_match_score,request_digest)
    values ($1,$2,'Fixture interns','auto_send',array['Intern'],75,decode(repeat('ab',32),'hex'))`, [owner, rule.id]);

  async function opportunity(title, distinct = false) {
    const { rows } = await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,
        company,title,first_seen_at,last_seen_at,requires_distinct_vacancy_review)
      values ($1,'fixture labs',lower($2),$3,$2,now(),now(),$4) returning id`, [owner, title, posting.company, distinct]);
    return rows[0].id;
  }
  async function source(roleId, platform, title, method, description = posting.description) {
    const { rows } = await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,
        external_key,company,title,description,application_method,recruiter_email,portal_url,instructions,content_sha256,
        first_seen_at,last_seen_at,availability)
      values ($1,$2,$3,$3,$2::uuid::text,$4,$5,$6,$7,$8,$9,'{}',$10,now(),now(),'open') returning id`, [
      owner, roleId, platform, posting.company, title, description, method,
      method === "direct_email" ? posting.recruiter_email : null,
      method === "external_portal" ? posting.listing_url : null, Buffer.from(posting.content_hash, "hex"),
    ]);
    return rows[0].id;
  }
  async function evaluate(roleId, sourceId) {
    const { rows } = await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values ($1,'evaluate',$2,$3,clock_timestamp()-interval '3 days',5) returning id`,
    [owner, randomUUID(), { opportunity_id: roleId, source_id: sourceId }]);
    return rows[0].id;
  }
  const role = await opportunity(posting.title);
  const first = await source(role, "jobstreet", posting.title, "external_portal");
  const direct = await source(role, "linkedin", posting.title, "direct_email");
  const contenders = await Promise.all(Array.from({ length: 20 }, (_, index) => evaluate(role, index % 2 ? direct : first)));
  assert.equal((await pool.query("select id from app.cv_versions")).rowCount, 0);
  const run = createQualificationWorker(pool);
  assert.ok((await Promise.all(contenders.map(() => run()))).every(Boolean));
  const jobs = await admin.query("select state, last_error_code from app.jobs where id = any($1::uuid[])", [contenders]);
  assert.ok(jobs.rows.some(job => job.state === "succeeded"));
  assert.ok(jobs.rows.every(job => job.state === "succeeded"
    || (job.state === "pending" && job.last_error_code === "qualification_retry")));
  const retrying = await admin.query(`update app.jobs set available_at = now() - interval '3 days'
    where id = any($1::uuid[]) and state = 'pending'`, [contenders]);
  for (let retry = 0; retry < retrying.rowCount; retry++) assert.equal(await run(), true);
  const finished = await admin.query("select count(*)::int as count from app.jobs where id = any($1::uuid[]) and state = 'succeeded'", [contenders]);
  assert.equal(finished.rows[0].count, contenders.length);

  const rowsFor = roleId => admin.query(`select id,cv_version_id,rule_snapshot,source_snapshot,selected_source_id,
     match_evidence,match_score,workflow,hold_reason from app.applications where user_id=$1 and opportunity_id=$2`, [owner, roleId]);
  const { rows } = await rowsFor(role);
  assert.equal(rows.length, 1);
  const [application] = rows;
  assert.equal(application.cv_version_id, cvId);
  assert.equal(application.rule_snapshot.id, rule.id);
  assert.equal(application.selected_source_id, direct);
  assert.equal(application.source_snapshot.content_hash, posting.content_hash);
  assert.equal(application.match_score, 75);
  assert.equal(application.match_evidence.distinct_requirements[0].cv_reference, "page 1, line 5");

  const retry = await evaluate(role, direct);
  await run();
  assert.equal((await admin.query("select state from app.jobs where id=$1", [retry])).rows[0].state, "succeeded");
  assert.deepEqual((await rowsFor(role)).rows, rows);
  const packetJobs = () => admin.query("select kind,payload from app.jobs where user_id=$1 and kind in ('tailor','dispatch')", [owner]);
  assert.deepEqual((await packetJobs()).rows, [{ kind: "tailor", payload: { application_id: application.id, application_version: 1 } }]);

  for (const [title, distinct, method, expected] of [
    ["Frontend Intern", true, "direct_email", "distinct_vacancy_review"],
    ["Platform Intern", false, null, "missing_destination"],
  ]) {
    const other = await opportunity(title, distinct);
    const postingId = await source(other, "linkedin", title, method);
    await evaluate(other, postingId);
    await run();
    const [created] = (await rowsFor(other)).rows;
    assert.equal(created.hold_reason, expected);
    assert.equal(created.workflow, method ? "draft_pending" : "needs_review");
  }
  await admin.query("update app.rules set min_match_score=0 where user_id=$1 and id=$2", [owner, rule.id]);
  const noRequirements = await opportunity("Developer Intern");
  const noSkillsSource = await source(noRequirements, "linkedin", "Developer Intern", "direct_email", "Work with our team.");
  await evaluate(noRequirements, noSkillsSource);
  await run();
  const [emptyMatch] = (await rowsFor(noRequirements)).rows;
  assert.equal(emptyMatch.match_score, 0);
  assert.equal(emptyMatch.hold_reason, "empty_requirements");
  const { rows: queued } = await packetJobs();
  assert.equal(queued.length, 4);
  assert.ok(queued.every(job => job.kind === "tailor"));

  const jobId = await evaluate(role, direct);
  const [lease] = (await pool.query("select * from app.claim_job('evaluate',90)")).rows;
  assert.equal(lease.job_id, jobId);
  await leaseTransaction(pool, lease)(async db => {
    assert.deepEqual((await db.query("select id from app.cv_versions")).rows, [{ id: cvId }]);
    assert.equal((await db.query("select app.retry_qualification() as retried")).rows[0].retried, true);
  });
  const [deferred] = (await admin.query(`select state, attempts, last_error_code,
      extract(epoch from available_at-clock_timestamp())::float as delay from app.jobs where id=$1`, [jobId])).rows;
  assert.equal(deferred.state, "pending");
  assert.equal(deferred.attempts, 1);
  assert.equal(deferred.last_error_code, "qualification_retry");
  assert.ok(deferred.delay > 0 && deferred.delay <= 10);
});
