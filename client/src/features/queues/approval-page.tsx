import { useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { applicationDetailQuery, applicationListKey, httpsLink, type Application, type ApplicationDetail, type ApplicationDraft } from "../../api/applications.ts";
import { ApiError } from "../../api/candidate.ts";
import type { DocumentSelection } from "../../api/documents.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { ApplicationFiles } from "../../components/ui/application-files.tsx";
import { Feedback, FieldError, Panel } from "../../components/ui/feedback.tsx";
import { DocumentUploadForm } from "../documents/document-upload-form.tsx";
import { ChatgptDraft } from "./chatgpt-draft.tsx";
import { ReviewDocuments } from "./review-documents.tsx";
import { QueueList } from "./queue-list.tsx";
import { useApplicationQueue } from "./use-application-queue.ts";

const reviewExplanations: Record<string, string> = {
  source_conflict: "Choose which posting instructions to use, then save a new revision.",
  subject_instruction_unresolved: "The posting's required subject could not be resolved.",
  letter_instruction_unresolved: "The posting's letter requirements could not be resolved.",
  incomplete_packet: "Add the email body before approving.", cover_letter_required: "Add the required cover letter.",
  unsupported_claims: "Revise claims that are unsupported by the selected CV.",
  candidate_name_required: "Set your full name in your profile before approving.",
  inline_letter_unresolved: "Include the required cover letter in the email body.",
  letter_pdf_unavailable: "The required cover letter PDF is unavailable. Save and verify the attachment.",
  sealed_payload_changed: "An earlier attempt was rejected. Review a documented portal option or close the application.",
  rule_changed: "The matching rule changed. This draft needs review before it can be used.",
  required_documents_missing: "Choose a ready file for every required OJT document.",
};

function ReviewDraft({ detail, action }: { detail: ApplicationDetail; action: (result: Application) => void }) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const { application, draft, sources } = detail;
  const sourceConflict = application.review_flags.includes("source_conflict");
  const [sourceId, setSourceId] = useState(sourceConflict ? "" : draft?.selected_source_id ?? "");
  const [subject, setSubject] = useState(draft?.subject ?? "");
  const [body, setBody] = useState(draft?.body ?? "");
  const [letter, setLetter] = useState(draft?.cover_letter ?? "");
  const savedDocuments = draft?.document_selections ?? [];
  const originalSelections = savedDocuments.map(({ document_id, requirement_id }) => ({ document_id, requirement_id }));
  const [selections, setSelections] = useState<DocumentSelection[]>(originalSelections);
  const [confirmDistinct, setConfirmDistinct] = useState(false);
  const [confirmClose, setConfirmClose] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [reloadError, setReloadError] = useState<unknown>();
  const [notice, setNotice] = useState("");
  const query = applicationDetailQuery(api, application.id);
  const source = sources.find(item => item.id === sourceId);
  const direct = source ? source.method === "direct_email" : !!draft?.recipient;
  const sameSource = sourceId === draft?.selected_source_id;
  const fixedSubject = !!source?.subject_instruction;
  const sourceChanged = !!source && (!sameSource || sourceConflict);
  const requirements = draft?.document_requirements ?? [];
  const changedDocuments = direct && !sourceChanged && JSON.stringify(selections) !== JSON.stringify(originalSelections);
  const missingDocuments = direct && requirements.some(requirement => !selections.some(file => file.requirement_id === requirement.id));
  const dirty = sourceChanged || changedDocuments || subject !== (draft?.subject ?? "")
    || body !== (draft?.body ?? "") || letter !== (draft?.cover_letter ?? "");
  const requiresDistinct = application.review_flags.includes("distinct_vacancy_review") || detail.prior_applications.length > 0;
  const stale = error instanceof ApiError && error.status === 409;
  const blocked = application.review_flags.filter(flag => flag !== "candidate_authored" && flag !== "distinct_vacancy_review");
  const sourceUrl = httpsLink(source?.listing_url) ?? httpsLink(source?.portal_url);

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!source || !dirty || stale) return;
    setPending(true);
    setError(undefined);
    setNotice("");
    try {
      const updated = await api.json<{ application: Application; draft: ApplicationDraft }>(`/applications/${application.id}/draft`, {
        method: "PATCH", retryAfterRefresh: true, body: {
          expected_version: application.version,
          ...(sourceChanged ? { selected_source_id: source.id } : {}),
          ...(direct && !fixedSubject && subject !== (draft?.subject ?? "") ? { subject } : {}),
          ...(direct && body !== (draft?.body ?? "") ? { body } : {}),
          ...(letter !== (draft?.cover_letter ?? "") ? { cover_letter: letter || null } : {}),
          ...(changedDocuments ? { documents: selections } : {}),
        },
      });
      cache.setQueryData<ApplicationDetail>(query.queryKey, { ...detail, ...updated });
      void cache.invalidateQueries({ queryKey: applicationListKey(api) });
      if (updated.application.workflow_state === "portal_ready") action(updated.application);
    } catch (cause) {
      setError(cause);
    } finally { setPending(false); }
  }

  async function submit(command: "approve" | "close") {
    if (stale || (command === "approve" && (!draft || dirty || missingDocuments || (requiresDistinct && !confirmDistinct)))) return;
    setPending(true);
    setError(undefined);
    setNotice("");
    try {
      const updated = await api.json<Application>(`/applications/${application.id}/${command}`, {
        method: "POST", retryAfterRefresh: true, body: { expected_version: application.version,
          ...(command === "approve" ? { draft_id: draft!.id, ...(requiresDistinct ? { confirm_distinct_vacancy: true } : {}) } : {}) },
      });
      cache.setQueryData<ApplicationDetail>(query.queryKey, { ...detail, application: updated });
      void cache.invalidateQueries({ queryKey: applicationListKey(api) });
      action(updated);
    } catch (cause) {
      setError(cause);
    } finally { setPending(false); }
  }

  async function reload() {
    setPending(true);
    setReloadError(undefined);
    try {
      const latest = await cache.fetchQuery(query);
      if (latest.application.workflow_state === "needs_review") {
        setError(undefined);
        setNotice("Latest draft loaded. Review it before approving.");
        setConfirmDistinct(false);
      } else action(latest.application);
    } catch (cause) { setReloadError(cause); } finally { setPending(false); }
  }

  return <>
    <p className="field-guidance" aria-live="polite">{draft ? `Draft revision ${draft.revision}` : "No draft saved yet"}
      {application.review_flags.includes("candidate_authored") ? " · Candidate-edited content" : ""}</p>
    {blocked.length > 0 && <ul>{blocked.map(flag => <li key={flag}>{reviewExplanations[flag] ?? `Review required: ${flag.replaceAll("_", " ")}.`}</li>)}</ul>}
    {requiresDistinct && <div className="review-note">
      <p>Review whether this posting is a different vacancy before approving another email.</p>
      {detail.prior_applications.length > 0 && <ul>{detail.prior_applications.map(prior => <li key={prior.id}>
        {prior.company} · {prior.role} · Applied {new Date(prior.applied_at).toLocaleDateString()}</li>)}</ul>}
    </div>}
    <form onSubmit={save}>
      <label>Application source<select value={sourceId} onChange={event => { setSourceId(event.target.value); setConfirmDistinct(false); }}>
        <option value="">Choose a posting</option>
        {sources.map(item => <option key={item.id} value={item.id} disabled={!item.method}>{item.platform} · {item.title}</option>)}
      </select><FieldError error={error} field="selected_source_id" /></label>
      {sourceUrl && <a href={sourceUrl} target="_blank" rel="noopener noreferrer">View source posting</a>}
      {source?.subject_instruction && <p>Posting subject instruction <strong>{source.subject_instruction}</strong></p>}
      <dl className="summary-list"><div><dt>Saved recipient</dt><dd>{draft?.recipient ?? "Unavailable"}</dd></div>
        {sourceChanged && source?.recruiter_email && <div><dt>Selected posting recipient</dt><dd>{source.recruiter_email}</dd></div>}</dl>
      {direct && <>
        <label>Subject<input type="text" maxLength={200} value={subject} readOnly={fixedSubject} onChange={event => setSubject(event.target.value)} />
          <FieldError error={error} field="subject" /></label>
        <div><label htmlFor="review-email-body">Email body</label><textarea id="review-email-body" rows={6} maxLength={20_000}
          value={body} onChange={event => setBody(event.target.value)} /><FieldError error={error} field="body" /></div>
      </>}
      <ChatgptDraft key={sourceId} applicationId={application.id} sourceId={sourceId} version={application.version}
        disabled={pending || stale} onUse={(suggestedLetter, inline) => {
          setLetter(suggestedLetter);
          if (inline) setBody(suggestedLetter);
        }} />
      <div><label htmlFor="review-cover-letter">Cover letter</label><textarea id="review-cover-letter" rows={7} maxLength={20_000}
        value={letter} onChange={event => setLetter(event.target.value)} /><FieldError error={error} field="cover_letter" /></div>
      {direct && !sourceChanged && <ReviewDocuments applicationId={application.id} requirements={requirements} selections={selections}
        saved={savedDocuments} files={draft?.files ?? []} disabled={pending || stale} onChange={setSelections} />}
      {direct && sourceChanged && <small>Save the selected posting before choosing its OJT attachments.</small>}
      <button type="submit" disabled={!source || !dirty || stale || pending}>Save draft revision</button>
    </form>
    {direct && !sourceChanged && <details className="document-upload-review review-note">
      <summary>Upload a document for this application</summary>
      <DocumentUploadForm applicationId={application.id} />
    </details>}
    {draft?.evidence.length ? <details><summary>CV evidence</summary><ul>{draft.evidence.map((item, index) => <li key={index}>
      <strong>{item.claim}</strong> · {item.cv_reference}<blockquote>{item.posting_excerpt}</blockquote>
    </li>)}</ul></details> : null}
    {draft && <ApplicationFiles id={application.id} files={draft.files} />}
    {dirty && <p>Save the draft to review its latest recipient, content and attachments.</p>}
    <Feedback error={error} />
    <Feedback error={reloadError} />
    {notice && <p role="status">{notice}</p>}
    {stale && <button type="button" disabled={pending} onClick={() => void reload()}>Load latest draft</button>}
    <div className="review-note">
      {requiresDistinct && <label className="choice"><input type="checkbox" checked={confirmDistinct} disabled={dirty || stale || pending}
        onChange={event => setConfirmDistinct(event.target.checked)} />I confirm this draft is for a different vacancy</label>}
      <FieldError error={error} field="confirm_distinct_vacancy" />
      <div className="actions">
        <button type="button" className="primary" disabled={!draft || !draft.recipient || !direct || !!blocked.length || missingDocuments
          || dirty || stale || pending || (requiresDistinct && !confirmDistinct)}
          onClick={() => void submit("approve")}>Approve and queue</button>
        {confirmClose ? <>
          <button type="button" disabled={stale || pending} onClick={() => void submit("close")}>Confirm close</button>
          <button type="button" disabled={pending} onClick={() => setConfirmClose(false)}>Keep in queue</button>
        </> : <button type="button" disabled={stale || pending} onClick={() => setConfirmClose(true)}>Close application</button>}
      </div>
    </div>
  </>;
}

function ApprovalDetail({ id, action }: { id: string; action: (result: Application) => void }) {
  const api = useWorkspace();
  const detail = useQuery({ ...applicationDetailQuery(api, id), refetchOnWindowFocus: false });
  return <Panel title={detail.data ? `${detail.data.application.company} · ${detail.data.application.role}` : "Application review"}>
    {detail.isPending && <p role="status">Loading draft…</p>}
    <Feedback error={detail.error} retry={() => void detail.refetch()} />
    {detail.data && (detail.data.application.workflow_state === "needs_review"
      ? <ReviewDraft key={`${detail.data.application.version}:${detail.data.draft?.id ?? "none"}`} detail={detail.data} action={action} />
      : <p>This application has moved out of the approval queue.</p>)}
  </Panel>;
}

export function ApprovalPage() {
  const queue = useApplicationQueue("needs_review");
  const [selected, setSelected] = useState<string>();
  const [notice, setNotice] = useState("");
  return <main className="workspace-main">
    <h1>Approval queue</h1>
    {notice && <p role="status">{notice}</p>}
    <div className="queue-layout">
      <QueueList queue={queue} title="Needs review" empty="No applications need review." selected={selected}
        select={id => { setNotice(""); setSelected(id); }} />
      {selected && <ApprovalDetail key={selected} id={selected} action={updated => {
        setNotice(updated.workflow_state === "queued" ? "Approved and queued. The tracker will show confirmed delivery."
          : updated.workflow_state === "closed" ? "Application closed."
            : updated.workflow_state === "portal_ready" ? "Application moved to the portal queue." : "Application updated.");
        setSelected(undefined);
      }} />}
    </div>
  </main>;
}
