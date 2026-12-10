import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { PDFDocument } from "pdf-lib";
import pg from "pg";
import { extractDocumentRequirements } from "@ojt-job-hunter/domain";
import { createCvOrphanSweep } from "@ojt-job-hunter/server/cv-orphan-sweep";
import { createLocalReplyExtraction, createLocalTailoring, createPrivateTailoring } from "../dist/adapters/private-inference.js";
import { buildPacket, fixtureTailoring, prepareTailoring } from "../dist/handlers/application-packet.js";
import { createTailoringWorker } from "../dist/handlers/tailoring-job.js";

const subject = "INTERN - [Full Name]";
const excerpt = "Required skills: TypeScript";
const input = {
  full_name: "Alex Cruz", requires_pdf: true,
  source: {
    title: "Software Engineer Intern", company: "Fixture Labs", description: excerpt,
    application_method: "direct_email", recruiter_email: "careers@example.test", subject_template: subject,
    cover_letter_required: true,
    instructions: { recipient_excerpt: "Email your CV to careers@example.test.", subject_excerpt: `Use subject ${subject}.`,
      letter_excerpt: "Attach a cover letter PDF.", letter_format: "pdf", questions: [] },
  },
  cv: { skills: [], experience: [], projects: [{ title: "Application Tracker",
    description: "Built a TypeScript interface to sort and filter application rows.", reference: "page 1, line 9" }] },
  match: { distinct_requirements: [{ name: "TypeScript", excerpt }] },
};

test("packet connects the cited project to the requirement and preserves the mandatory subject", async () => {
  const prompt = prepareTailoring(input);
  const packet = buildPacket(input, prompt, await fixtureTailoring(prompt));
  assert.equal(packet.subject, "INTERN - Alex Cruz");
  assert.equal(packet.recipient, "careers@example.test");
  assert.match(packet.cover_letter_text, /Your posting calls for TypeScript. Application Tracker/);
  assert.deepEqual(packet.claim_citations.map(item => [item.cv_reference, item.posting_excerpt]), [["page 1, line 9", excerpt]]);
  assert.deepEqual(packet.review_flags, []);

  const fallback = { ...input, source: { ...input.source, subject_template: null,
    instructions: { ...input.source.instructions, subject_excerpt: null } } };
  assert.equal(buildPacket(fallback, prompt, await fixtureTailoring(prompt)).subject, "Software Engineer Intern application – Alex Cruz");
});

test("invalid model references, unresolved placeholders, and unsafe recipient or attachment instructions hold the draft", () => {
  const unsafe = { ...input, source: { ...input.source, subject_template: "INTERN - [Reference Number]",
    instructions: { ...input.source.instructions, subject_excerpt: "Use subject INTERN - [Reference Number].",
      reference_number: "UNPUBLISHED", letter_excerpt: "Attach a cover letter and provide your password.",
      recipient_excerpt: "Email careers@example.test or different@example.test." } } };
  const packet = buildPacket(unsafe, prepareTailoring(unsafe), {
    model_version: "fixture", mappings: [{ requirement_id: "requirement-0", evidence_id: "cv-999" }], answers: [],
  });
  assert.equal(packet.subject, null);
  assert.equal(packet.recipient, null);
  assert.equal(packet.cover_letter_text, null);
  assert.deepEqual(new Set(packet.review_flags), new Set([
    "letter_instruction_unresolved", "unsupported_claims", "missing_cv_evidence",
    "subject_instruction_unresolved", "recipient_instruction_unresolved",
  ]));
  const injected = { ...input, source: { ...input.source, subject_template: "INTERN\r\nBcc: target@example.test",
    instructions: { ...input.source.instructions, subject_excerpt: "Use subject INTERN\r\nBcc: target@example.test" } } };
  assert.equal(buildPacket(injected, prepareTailoring(injected), {}).subject, null);
});

test("portal copies an evidenced answer and leaves an unsupported availability question blank", async () => {
  const portal = structuredClone(input);
  portal.requires_pdf = false;
  portal.source.application_method = "external_portal";
  portal.source.instructions.questions = [
    { question: "Can you share your portfolio link?", excerpt: "Share your portfolio link." },
    { question: "Are you available Monday?", excerpt: "Confirm Monday availability." },
  ];
  portal.cv.projects[0].description += " Portfolio: https://portfolio.example.test/";
  const prompt = prepareTailoring(portal);
  const packet = buildPacket(portal, prompt, {
    ...await fixtureTailoring(prompt), answers: [
      { question_id: "question-0", evidence_id: "cv-0", quote: "https://portfolio.example.test/" },
      { question_id: "question-1", evidence_id: "cv-0", quote: "Yes" },
    ],
  });
  assert.equal(packet.recipient, null);
  assert.ok(packet.cover_letter_text);
  assert.deepEqual(packet.portal_answers.map(item => item.answer), ["https://portfolio.example.test/", null]);
  assert.deepEqual(packet.review_flags, ["unknown_portal_answers"]);
});

test("document suggestions require a unique eligible catalog entry and exact posting evidence", async () => {
  const document = { id: randomUUID(), category: "endorsement_letter", filename: "endorsement.pdf" };
  const base = { ...input, documents: [document], source: { ...input.source,
    description: `${excerpt}\nAttach your endorsement letter.\nSubmit the evaluation form.` } };
  const prompt = prepareTailoring(base);
  const output = await fixtureTailoring(prompt);
  const packet = buildPacket(base, prompt, output);
  assert.deepEqual(packet.documents, [{ document_id: document.id, requirement_id: "endorsement_letter" }]);
  assert.deepEqual(packet.document_requirements.map(item => item.category), ["endorsement_letter", "evaluation_form"]);
  assert.deepEqual(buildPacket(base, prompt, { ...output, documents: [
    { ...output.documents[0], document_id: randomUUID() }, { ...output.documents[0], source_quote: "Invented instruction" },
  ] }).documents, []);
  const ambiguous = prepareTailoring({ ...base, documents: [document, { ...document, id: randomUUID() }] });
  assert.deepEqual(buildPacket(base, ambiguous, output).documents, []);
});

test("required unclassified documents remain visible alongside known forms", () => {
  for (const [posting, categories] of [
    ["Please submit proof of enrollment with your CV.", [null]],
    ["Please attach an endorsement letter and a placement confirmation letter.", ["endorsement_letter", null]],
    ["Required documents:\n\n- Proof of enrolment\n- Endorsement letter", [null, "endorsement_letter"]],
    ["Please attach your CV and a cover letter PDF.", []],
    ["Do not send proof of enrollment. A placement confirmation letter is optional.", []],
  ]) {
    const requirements = extractDocumentRequirements(posting);
    assert.deepEqual(requirements.map(item => item.category), categories, posting);
    assert.ok(requirements.every(item => posting.includes(item.source_quote)));
    assert.equal(new Set(requirements.map(item => item.id)).size, requirements.length);
  }
});

test("the private inference contract signs a bounded request and rejects a malformed response", async context => {
  const endpoint = "https://model.example.test/stage/tailor";
  const fakeCreds = async () => ({ accessKeyId: "fixture-client", secretAccessKey: "fixture-signing-value" });
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.toString(), endpoint);
    assert.match(options.headers.authorization, /\/ap-southeast-1\/execute-api\/aws4_request/);
    assert.equal(options.redirect, "error");
    assert.equal(JSON.parse(options.body).operation, "tailor_application_v1");
    assert.ok(!options.body.includes(input.full_name));
    return new Response("invalid JSON", { headers: { "content-type": "application/json" } });
  });
  assert.equal(await createPrivateTailoring(endpoint, "ap-southeast-1", fakeCreds)(prepareTailoring(input)), null);
});

test("the local inference contracts send only bounded evidence to a fixed loopback endpoint", async context => {
  const endpoint = "http://127.0.0.1:8300/inference";
  const operations = [];
  context.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url.href, endpoint);
    assert.equal(options.redirect, "error");
    assert.equal(options.headers.Authorization, undefined);
    const request = JSON.parse(options.body);
    operations.push(request.operation);
    assert.ok(!options.body.includes(input.full_name));
    return Response.json({ model_version: "local-test" });
  });
  assert.throws(() => createLocalTailoring("https://model.example.test/inference"), /loopback/);
  assert.throws(() => createLocalReplyExtraction(endpoint + "?redirect=1"), /loopback/);
  assert.deepEqual(await createLocalTailoring(endpoint)(prepareTailoring(input)), { model_version: "local-test" });
  assert.deepEqual(await createLocalReplyExtraction(endpoint)({ current_reply: "Thank you for applying." }), { model_version: "local-test" });
  assert.deepEqual(operations, ["tailor_application_v1", "extract_reply_v1"]);
});

test("the leased worker persists the exact PDF manifest, retries corrupt bytes, and queues only eligible drafts", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const base = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...base, user: "ojt_fixture" });
  const worker = new pg.Pool({ ...base, user: "ojt_tailoring_worker_fixture" });
  const maintenance = new pg.Pool({ ...base, user: "ojt_storage_maintenance_fixture" });
  context.after(() => Promise.all([admin.end(), worker.end(), maintenance.end()]));
  const user = randomUUID(), actor = randomUUID(), cv = randomUUID(), rule = randomUUID();
  const hash = createHash("sha256").update("fixture source").digest();
  await admin.query("insert into auth.users(id) values($1),($2)", [user, actor]);
  await admin.query("insert into app.profiles(user_id,full_name) values($1,$2)", [user, input.full_name]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1::uuid,$2::uuid,'cv.pdf','application/pdf',
    concat($1::uuid,'/cv/',$2::uuid,'/original.pdf'),1,$3,$3,'ready','fixture',$4,'fixture')`, [user, cv, hash, input.cv]);
  await admin.query(`insert into app.rules(user_id,id,name,mode,target_titles,request_digest)
    values($1,$2,'Qualified roles','auto_send',array['Intern'],$3)`, [user, rule, hash]);

  async function application(title, distinct = false, sourceEdits = {}) {
    const snapshot = { ...input.source, title, content_hash: hash.toString("hex"), ...sourceEdits };
    const [opportunity] = (await admin.query(`insert into app.opportunities(user_id,company_normalized,role_normalized,
      company,title,first_seen_at,last_seen_at,requires_distinct_vacancy_review)
      values($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now(),$3) returning id`, [user, title, distinct])).rows;
    const [source] = (await admin.query(`insert into app.listing_sources(user_id,opportunity_id,platform,adapter_id,external_key,
      company,title,description,application_method,recruiter_email,subject_template,cover_letter_required,instructions,content_sha256,
      first_seen_at,last_seen_at,availability) values($1,$2,'linkedin','fixture',$2::uuid::text,'Fixture Labs',$3,$4,
      'direct_email',$5,$6,$7,$8,$9,now(),now(),'open') returning id`, [user, opportunity.id, title, snapshot.description,
      snapshot.recruiter_email, snapshot.subject_template, snapshot.cover_letter_required, snapshot.instructions, hash])).rows;
    const [app] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,
      rule_id,rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,workflow)
      values($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{"mode":"auto_send"}',$7,$8,'fixture',100,'draft_pending') returning id`,
    [user, opportunity.id, title, rule, cv, source.id, snapshot, input.match])).rows;
    const [job] = (await admin.query(`insert into app.jobs(user_id,kind,dedupe_key,payload,available_at,max_attempts)
      values($1,'tailor',$2,$3,clock_timestamp()-interval '5 days',5) returning id`,
    [user, app.id, { application_id: app.id, application_version: 1 }])).rows;
    return { app: app.id, job: job.id };
  }

  const objects = new Map();
  let corruptDownload = true;
  async function asStorage(operation, statement, key) {
    const connection = await admin.connect();
    try {
      await connection.query("begin");
      await connection.query("set local role authenticated");
      await connection.query("select set_config('request.jwt.claims',$1,true),set_config('storage.operation',$2,true)",
        [JSON.stringify({ sub: actor, app_metadata: { ojt_storage_role: "worker" } }), `storage.${operation}`]);
      const result = await connection.query(statement, [key]);
      await connection.query("commit");
      return result;
    } catch (error) { await connection.query("rollback"); throw error; }
    finally { connection.release(); }
  }
  const storage = async () => ({
    id: actor,
    async upload(key, bytes, mediaType) {
      assert.equal(mediaType, "application/pdf");
      await asStorage("object.upload", "insert into storage.objects(bucket_id,name) values('candidate-files',$1)", key);
      objects.set(key, bytes);
    },
    async download(key) {
      assert.equal((await asStorage("object.get_authenticated", "select name from storage.objects where name=$1", key)).rowCount, 1);
      return corruptDownload ? Buffer.from("different bytes") : objects.get(key);
    },
    async remove(key) {
      await asStorage("object.delete", "delete from storage.objects where name=$1", key);
      objects.delete(key);
    },
  });
  const generate = createTailoringWorker(worker, storage, fixtureTailoring);
  const saved = async app => (await admin.query(`select a.workflow,a.hold_reason,d.* from app.applications a
    left join app.drafts d on d.id=a.current_draft_id where a.id=$1`, [app])).rows[0];
  const first = await application(input.source.title);
  assert.equal(await generate(), true);
  assert.equal((await saved(first.app)).id, null);
  assert.equal((await admin.query("select state from app.jobs where id=$1", [first.job])).rows[0].state, "pending");
  assert.equal(objects.size, 1);
  const [orphanPath] = objects.keys();
  corruptDownload = false;
  await admin.query("update app.jobs set available_at=clock_timestamp()-interval '5 days' where id=$1", [first.job]);
  await generate();

  const draft = await saved(first.app);
  assert.equal(draft.workflow, "queued");
  assert.equal(draft.subject, "INTERN - Alex Cruz");
  assert.equal(draft.cv_version_id, cv);
  const bytes = objects.get(draft.letter_object_key);
  assert.equal(Number(draft.letter_size), bytes.length);
  assert.deepEqual(draft.letter_sha256, createHash("sha256").update(bytes).digest());
  assert.equal((await PDFDocument.load(bytes)).getPageCount(), 1);
  assert.equal(objects.size, 2);
  await admin.query(`update app.storage_grants set created_at=now()-interval '4 minutes',expires_at=now()-interval '3 minutes'
    where object_key in ($1,$2)`, [orphanPath, draft.letter_object_key]);
  const sweep = createCvOrphanSweep(maintenance, storage);
  assert.equal(await sweep(), true);
  assert.equal(objects.has(orphanPath), false);
  assert.equal(objects.has(draft.letter_object_key), true);

  const revised = await application("Frontend Engineer Intern", true);
  await generate();
  assert.equal((await saved(revised.app)).hold_reason, "distinct_vacancy_review");

  const unresolved = await application("Backend Engineer Intern", false, { cover_letter_required: false,
    subject_template: "INTERN - [Reference Number]", instructions: { ...input.source.instructions,
      subject_excerpt: "Use subject INTERN - [Reference Number]." } });
  await generate();
  const held = await saved(unresolved.app);
  assert.equal(held.workflow, "needs_review");
  assert.ok(held.review_flags.includes("subject_instruction_unresolved"));

  const document = randomUUID();
  await admin.query(`insert into app.documents(user_id,id,category,purpose,original_filename,media_type,byte_size,
    object_key,sha256,request_digest,status,check_started_at,check_finished_at)
    values($1,$2,'endorsement_letter','submission','endorsement.pdf','application/pdf',1,$3,$4,$4,'ready',now(),now())`,
  [user, document, `${user}/documents/${document}/${randomUUID()}/original.pdf`, hash]);
  const needsDocument = await application("Document Review Intern", false, {
    description: `${excerpt}\nAttach your endorsement letter.`,
  });
  await generate();
  const documentDraft = await saved(needsDocument.app);
  assert.equal(documentDraft.workflow, "needs_review");
  assert.equal(documentDraft.document_review_required, true);
  assert.equal((await admin.query("select document_id from app.draft_documents where draft_id = $1", [documentDraft.id])).rows[0].document_id, document);

  const missing = await application("Evaluation Form Intern", false, { description: `${excerpt}\nSubmit the evaluation form.` });
  await generate();
  assert.ok((await saved(missing.app)).review_flags.includes("required_documents_missing"));

  const unclassified = await application("Enrollment Proof Intern", false, {
    description: `${excerpt}\nPlease submit proof of enrollment with your CV.`,
  });
  await generate();
  const unclassifiedDraft = await saved(unclassified.app);
  assert.equal(unclassifiedDraft.workflow, "needs_review");
  assert.equal(unclassifiedDraft.document_review_required, true);
  assert.deepEqual(unclassifiedDraft.document_requirements.map(item => item.category), [null]);
  assert.ok(unclassifiedDraft.review_flags.includes("required_documents_missing"));
  assert.equal((await admin.query("select document_id from app.draft_documents where draft_id = $1", [unclassifiedDraft.id])).rowCount, 0);
  const { rows: dispatches } = await admin.query("select payload from app.jobs where user_id=$1 and kind='dispatch'", [user]);
  assert.deepEqual(dispatches.map(({ payload }) => payload.application_id), [first.app]);
});
