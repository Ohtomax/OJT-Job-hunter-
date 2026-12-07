import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { test } from "node:test";
import pg from "pg";
import { createApp } from "../dist/http/app.js";
import { renderLetterPdf } from "../dist/integrations/letter-pdf.js";
import { parseApproval, parseDraftPatch } from "../dist/modules/applications/review-input.js";

const email = "careers@example.test";
const requiredSubject = "INTERN - [Full Name]";
const subject = "INTERN - Alex Cruz";
const letter = "Dear hiring team,\n\nApplication Tracker (project): Built a TypeScript tracker.\n\nBest regards,\nAlex Cruz";
const cvData = { projects: [{ title: "Application Tracker", description: "Built a TypeScript tracker.", reference: "page 1, line 2" }] };
const digest = bytes => createHash("sha256").update(bytes).digest();

test("application commands reject unknown fields, impossible versions, and multiline subjects", () => {
  for (const body of [
    { expected_version: 1 }, { expected_version: 0, body: "Hello" }, { expected_version: 1, recipient: email },
    { expected_version: 1, subject: "Apply\nBcc: other@example.test" },
  ]) assert.throws(() => parseDraftPatch(body), error => error.status === 422);
  assert.throws(() => parseApproval({ expected_version: 1, draft_id: randomUUID(), confirm_distinct_vacancy: "true" }), error => error.status === 422);
});

test("HTTP review revisions, verified files, distinct-vacancy approval, and close are owner and version bound", {
  skip: !process.env.OJT_FIXTURE_PG_PORT,
}, async context => {
  const config = { host: "127.0.0.1", port: Number(process.env.OJT_FIXTURE_PG_PORT), database: "ojt_permissions_fixture" };
  const admin = new pg.Pool({ ...config, user: "ojt_fixture" });
  const pool = new pg.Pool({ ...config, user: "ojt_api_fixture" });
  context.after(() => Promise.all([admin.end(), pool.end()]));
  const owner = randomUUID(), foreign = randomUUID(), actor = randomUUID(), cv = randomUUID(), rule = randomUUID();
  const cvBytes = Buffer.from("synthetic CV PDF contents");
  const cvPath = `${owner}/cv/${cv}/original.pdf`;
  const fileMap = new Map([[cvPath, cvBytes]]);
  const corrupt = new Set();
  await admin.query("insert into auth.users(id) values($1),($2),($3)", [owner, foreign, actor]);
  await admin.query("insert into app.profiles(user_id,full_name) values($1,'Alex Cruz'),($2,'Other Candidate')", [owner, foreign]);
  await admin.query(`insert into app.cv_versions(user_id,id,original_filename,media_type,object_key,byte_size,sha256,request_digest,
    parse_state,extracted_text,structured_cv,parser_version) values($1,$2,'cv.pdf','application/pdf',$3,$4,$5,$5,'ready','fixture',$6,'fixture')`,
  [owner, cv, cvPath, cvBytes.length, digest(cvBytes), cvData]);
  await admin.query("insert into app.rules(user_id,id,name,target_titles,request_digest) values($1,$2,'Interns',array['Intern'],$3)",
    [owner, rule, digest(cvBytes)]);

  async function addSource(role, title, { platform = "linkedin", destination = email, pdf = false,
    description = "Required skills: TypeScript" } = {}) {
    const sourceHash = digest(`${role}:${platform}:${destination}`);
    const instructions = destination ? {
      recipient_excerpt: `Email your CV to ${destination}.`, subject_excerpt: `Use subject ${requiredSubject}.`,
      letter_format: pdf ? "pdf" : null, letter_excerpt: pdf ? "Attach a cover letter PDF." : null,
    } : { questions: [{ question: "Share your portfolio link", excerpt: "Add your portfolio link." }] };
    const [source] = (await admin.query(`insert into app.listing_sources (user_id,opportunity_id,platform,adapter_id,external_key,
      company,title,description,application_method,recruiter_email,portal_url,subject_template,cover_letter_required,instructions,
      content_sha256,first_seen_at,last_seen_at,availability) values($1,$2,$3,$3,$2::uuid::text,'Fixture Labs',$4,
      $12,$5,$6,$7,$8,$9,$10,$11,now(),now(),'open') returning id`, [owner, role, platform, title,
      destination ? "direct_email" : "external_portal", destination, destination ? null : "https://jobs.example.test/apply",
      destination ? requiredSubject : null, pdf, instructions, sourceHash, description])).rows;
    return { ...source, hash: sourceHash, instructions };
  }

  async function makeApplication(title, { distinct = false, pdf = false, description, requirements = [] } = {}) {
    const [role] = (await admin.query(`insert into app.opportunities (user_id,company_normalized,role_normalized,company,title,
      first_seen_at,last_seen_at,requires_distinct_vacancy_review) values ($1,'fixture labs',lower($2),'Fixture Labs',$2,now(),now(),$3)
      returning id`, [owner, title, distinct])).rows;
    const source = await addSource(role.id, title, { pdf, description });
    const snapshot = { id: source.id, title, company: "Fixture Labs", content_hash: source.hash.toString("hex") };
    const [app] = (await admin.query(`insert into app.applications(user_id,opportunity_id,company_normalized,role_normalized,
      rule_id,rule_version,cv_version_id,selected_source_id,rule_snapshot,source_snapshot,match_evidence,score_version,match_score,
      workflow,hold_reason) values ($1,$2,'fixture labs',lower($3),$4,1,$5,$6,'{}',$7,'{}','fixture',80,'needs_review',$8) returning id`,
    [owner, role.id, title, rule, cv, source.id, snapshot, distinct ? "distinct_vacancy_review" : null])).rows;
    const draft = randomUUID();
    const path = pdf ? `${owner}/letters/${app.id}/${draft}/cover-letter.pdf` : null;
    const bytes = pdf ? await renderLetterPdf(letter) : null;
    if (path) fileMap.set(path, bytes);
    await admin.query(`insert into app.drafts(user_id,id,application_id,revision,cv_version_id,source_id,source_snapshot,
      template_version,recipient,subject,body_text,cover_letter_text,portal_answers,claim_citations,review_flags,
      letter_object_key,letter_filename,letter_sha256,letter_size,created_by,document_requirements,document_review_required)
      values($1,$2,$3,1,$4,$5,$6,'fixture',$7,$8,'Thank you for your consideration.',$9,'[]','[]',$10,$11,$12,$13,$14,'worker',$15,$16)`,
    [owner, draft, app.id, cv, source.id, snapshot, email, subject, pdf ? letter : null, distinct ? ["distinct_vacancy_review"] : [],
      path, pdf ? "cover-letter.pdf" : null, bytes ? digest(bytes) : null, bytes?.length ?? null,
      JSON.stringify(requirements), requirements.length > 0]);
    await admin.query("update app.applications set current_draft_id=$2 where id=$1", [app.id, draft]);
    return { id: app.id, role: role.id, source: source.id, draft, title, version: 2 };
  }

  async function hasGrant(path, operation) {
    return (await admin.query(`select 1 from app.storage_grants where user_id=$1 and service_auth_uid=$2
      and object_key=$3 and operation=$4 and expires_at>clock_timestamp()`, [owner, actor, path, operation])).rowCount > 0;
  }

  const app = createApp({ pool, webOrigin: "http://localhost:5173", rateStore: { retryAfter: async () => 0 },
    authenticate: async token => ({ userId: token === "ey.a.b" ? owner : foreign }),
    cvStorage: async () => ({ id: actor,
      async download(path) {
        assert.ok(await hasGrant(path, "read"));
        const bytes = fileMap.get(path);
        assert.ok(bytes);
        return corrupt.has(path) ? Buffer.alloc(bytes.length) : bytes;
      },
      async upload(path, bytes, mediaType) {
        assert.equal(mediaType, "application/pdf");
        assert.ok(await hasGrant(path, "create"));
        assert.ok(!fileMap.has(path));
        fileMap.set(path, bytes);
      },
    }),
  });
  const http = app.listen(0, "127.0.0.1");
  context.after(() => new Promise((resolve, reject) => http.close(error => error ? reject(error) : resolve())));
  await once(http, "listening");
  const send = async (target, action, payload, token = "ey.a.b") => {
    const response = await fetch(`http://127.0.0.1:${http.address().port}/api/v1/applications/${target.id}/${action}`, {
      method: action === "draft" ? "PATCH" : "POST", headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    return { status: response.status, data: await response.json() };
  };
  const original = await makeApplication("Software Engineer Intern", { distinct: true, pdf: true });
  const command = { expected_version: original.version, draft_id: original.draft };
  assert.equal((await send(original, "approve", command, "ey.b.c")).status, 404);
  assert.equal((await send(original, "approve", command)).data.error.code, "distinct_vacancy_required");
  assert.equal((await send(original, "draft", { expected_version: original.version, subject: "Different subject" })).status, 422);

  const changed = await send(original, "draft", { expected_version: original.version, body: "Thank you for your time." });
  assert.equal(changed.status, 200, JSON.stringify(changed.data));
  const { application: row, draft: edited } = changed.data;
  assert.deepEqual([row.workflow_state, row.version, edited.revision, edited.subject], ["needs_review", 3, 2, subject]);
  assert.ok(row.review_flags.includes("candidate_authored"));
  assert.notEqual(edited.id, original.draft);
  assert.equal(edited.files[1].sha256, digest(fileMap.get(`${owner}/letters/${original.id}/${edited.id}/cover-letter.pdf`)).toString("hex"));
  assert.equal((await send(original, "approve", { ...command, confirm_distinct_vacancy: true })).status, 409);
  const approve = { expected_version: row.version, draft_id: edited.id, confirm_distinct_vacancy: true };
  corrupt.add(cvPath);
  assert.equal((await send(original, "approve", approve)).data.error.code, "invalid_application_files");
  corrupt.clear();
  const accepted = await send(original, "approve", approve);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.data));
  assert.equal(accepted.data.workflow_state, "queued");
  assert.equal((await send(original, "approve", approve)).status, 409);
  const [dispatch] = (await admin.query(`select payload from app.jobs where kind='dispatch' and payload->>'application_id'=$1`, [original.id])).rows;
  assert.deepEqual(dispatch.payload, { application_id: original.id, application_version: 4, draft_id: edited.id, confirm_distinct_vacancy: true });

  const ungrounded = await makeApplication("Full-Stack Intern");
  const ungroundedEdit = await send(ungrounded, "draft", { expected_version: ungrounded.version, body: "I have a decade of paid TypeScript experience." });
  assert.equal(ungroundedEdit.status, 200, JSON.stringify(ungroundedEdit.data));
  assert.ok(ungroundedEdit.data.application.review_flags.includes("unsupported_claims"));
  assert.equal((await send(ungrounded, "approve", { expected_version: ungroundedEdit.data.application.version,
    draft_id: ungroundedEdit.data.draft.id })).data.error.code, "review_unresolved");

  const documentReview = await makeApplication("OJT Document Intern");
  const documentIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  for (const [index, document] of documentIds.entries()) {
    const user = index === 2 ? foreign : owner;
    const path = `${user}/documents/${document}/${randomUUID()}/original.pdf`;
    const bytes = Buffer.from(document);
    fileMap.set(path, bytes);
    await admin.query(`insert into app.documents(user_id,id,category,purpose,original_filename,media_type,byte_size,application_id,
      object_key,sha256,request_digest,status,check_started_at,check_finished_at)
      values($1,$2,'endorsement_letter','submission','endorsement.pdf','application/pdf',$3,$4,$5,$6,$6,'ready',now(),now())`,
    [user, document, bytes.length, index === 3 ? original.id : null, path, digest(bytes)]);
  }
  const selectDoc = (version, document) => send(documentReview, "draft", { expected_version: version,
    documents: [{ document_id: document, requirement_id: null }] });
  assert.equal((await selectDoc(documentReview.version, documentIds[2])).data.error.code, "invalid_document_selection");
  assert.equal((await selectDoc(documentReview.version, documentIds[3])).data.error.code, "invalid_document_selection");
  const initialDocument = await selectDoc(documentReview.version, documentIds[0]);
  assert.equal(initialDocument.status, 200, JSON.stringify(initialDocument.data));
  assert.equal(initialDocument.data.draft.document_review_required, true);
  assert.equal(initialDocument.data.draft.files.at(-1).file_id, documentIds[0]);
  const replacement = await selectDoc(initialDocument.data.application.version, documentIds[1]);
  assert.equal(replacement.status, 200, JSON.stringify(replacement.data));
  assert.equal(replacement.data.draft.files.at(-1).file_id, documentIds[1]);
  assert.equal(replacement.data.draft.revision, initialDocument.data.draft.revision + 1);
  assert.equal((await selectDoc(initialDocument.data.application.version, documentIds[0])).status, 409);
  assert.equal((await send(documentReview, "approve", { expected_version: initialDocument.data.application.version,
    draft_id: initialDocument.data.draft.id })).status, 409);
  const selectedDocumentCommand = { expected_version: replacement.data.application.version, draft_id: replacement.data.draft.id };
  const documentPath = [...fileMap.keys()].find(path => path.includes(documentIds[1]));
  corrupt.add(documentPath);
  assert.equal((await send(documentReview, "approve", selectedDocumentCommand)).data.error.code, "invalid_application_files");
  corrupt.delete(documentPath);
  const documentApproval = await send(documentReview, "approve", selectedDocumentCommand);
  assert.equal(documentApproval.status, 202, JSON.stringify(documentApproval.data));

  const postingInstructions = "Please attach an endorsement letter and a placement confirmation letter.";
  const knownRequirement = { id: "endorsement_letter", category: "endorsement_letter", label: "Endorsement Letter",
    source_quote: postingInstructions };
  const legacyDraft = await makeApplication("Previous Attachment Intern", {
    description: postingInstructions, requirements: [knownRequirement],
  });
  await admin.query(`insert into app.draft_documents(user_id,application_id,draft_id,document_id,position,requirement_id,selected_by,selection_reason)
    values($1,$2,$3,$4,0,$5,'ai','Matched the posting requirement')`,
  [owner, legacyDraft.id, legacyDraft.draft, documentIds[0], knownRequirement.id]);
  const incomplete = await send(legacyDraft, "draft", { expected_version: legacyDraft.version, body: "Thank you for your time." });
  assert.equal(incomplete.status, 200, JSON.stringify(incomplete.data));
  const addedRequirement = incomplete.data.draft.document_requirements.find(item => item.category === null);
  assert.ok(addedRequirement, "Saving an older draft should add the newly detected requirement");
  assert.equal(incomplete.data.draft.document_selections[0].document_id, documentIds[0]);
  const approval = { expected_version: incomplete.data.application.version, draft_id: incomplete.data.draft.id };
  assert.equal((await send(legacyDraft, "approve", approval)).data.error.code, "required_documents_missing");
  const mapped = await send(legacyDraft, "draft", { expected_version: approval.expected_version, documents: [
    { document_id: documentIds[0], requirement_id: knownRequirement.id },
    { document_id: documentIds[1], requirement_id: addedRequirement.id },
  ] });
  assert.equal(mapped.status, 200, JSON.stringify(mapped.data));
  assert.equal((await send(legacyDraft, "approve", { expected_version: mapped.data.application.version,
    draft_id: mapped.data.draft.id })).status, 202);

  const race = await makeApplication("Backend Intern");
  const raceVersion = { expected_version: race.version };
  const contenders = await Promise.all([send(race, "approve", { ...raceVersion, draft_id: race.draft }), send(race, "close", raceVersion)]);
  assert.equal(contenders.filter(item => item.status >= 200 && item.status < 300).length, 1);
  assert.equal(contenders.find(item => item.status === 409).data.error.code, "version_conflict");

  const alternative = await makeApplication("Platform Intern");
  const extra = await addSource(alternative.role, alternative.title, { platform: "jobstreet", destination: "other@example.test" });
  const selectVersion = { expected_version: alternative.version };
  assert.equal((await send(alternative, "approve", { ...selectVersion, draft_id: alternative.draft })).data.error.code, "source_conflict");
  assert.equal((await send(alternative, "draft", { ...selectVersion, selected_source_id: original.source })).status, 422);
  const selected = await send(alternative, "draft", { ...selectVersion, selected_source_id: extra.id, body: "Thank you for your time." });
  assert.equal(selected.data.draft.recipient, "other@example.test");
  assert.equal((await send(alternative, "approve", { expected_version: selected.data.application.version, draft_id: selected.data.draft.id })).status, 202);

  const portalCandidate = await makeApplication("QA Intern");
  const portal = await addSource(portalCandidate.role, portalCandidate.title, { platform: "jobstreet", destination: null });
  const portalEdit = { expected_version: portalCandidate.version, selected_source_id: portal.id, cover_letter: "Thank you for your time." };
  assert.equal((await send(portalCandidate, "draft", { ...portalEdit, answers: [{ question: "Unknown question", answer: "Yes" }] })).status, 422);
  const manual = await send(portalCandidate, "draft", portalEdit);
  assert.equal(manual.status, 200, JSON.stringify(manual.data));
  assert.equal(manual.data.application.workflow_state, "portal_ready");
  assert.equal(manual.data.draft.recipient, null);
  const submission = { expected_version: manual.data.application.version };
  assert.equal(manual.data.application.applied_at, null);
  assert.equal((await send(portalCandidate, "portal-submission", submission, "ey.b.c")).status, 404);
  assert.equal((await send(portalCandidate, "portal-submission", { ...submission, applied_at: "2026-11-01T00:00:00Z" })).status, 422);
  assert.equal((await send(original, "portal-submission", { expected_version: accepted.data.version })).status, 409);
  const confirmations = await Promise.all([send(portalCandidate, "portal-submission", submission),
    send(portalCandidate, "portal-submission", submission)]);
  assert.deepEqual(confirmations.map(response => response.status).sort(), [200, 409]);
  const submitted = confirmations.find(response => response.status === 200).data;
  assert.deepEqual([submitted.workflow_state, submitted.status, submitted.method, submitted.version],
    ["portal_submitted", "applied", "external_portal", submission.expected_version + 1]);
  assert.ok(Date.parse(submitted.applied_at) <= Date.now());
  assert.equal((await send(portalCandidate, "portal-submission", { expected_version: submitted.version })).status, 409);
  await admin.query("update app.applications set status_override='interview_invite' where id=$1", [portalCandidate.id]);
  const [manualRow] = (await admin.query("select version,applied_at from app.applications where id=$1", [portalCandidate.id])).rows;
  assert.equal((await send(portalCandidate, "portal-submission", { expected_version: Number(manualRow.version) })).status, 409);
  assert.equal(manualRow.applied_at.getTime(), Date.parse(submitted.applied_at));
  assert.equal((await admin.query("select from app.dispatches where application_id=$1", [portalCandidate.id])).rowCount, 0);
  assert.equal((await admin.query("select from app.jobs where payload->>'application_id'=$1", [portalCandidate.id])).rowCount, 0);
  assert.equal((await admin.query("select from app.applications where opportunity_id=$1", [portalCandidate.role])).rowCount, 1);
});
