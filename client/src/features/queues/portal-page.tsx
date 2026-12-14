import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { applicationDetailQuery, applicationListKey, httpsLink, type Application, type ApplicationDetail } from "../../api/applications.ts";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback, Panel } from "../../components/ui/feedback.tsx";
import { QueueList } from "./queue-list.tsx";
import { useApplicationQueue } from "./use-application-queue.ts";
import { PortalAssistance } from "./portal-assistance.tsx";

function CopyText({ label, value }: { label: string; value: string }) {
  const [message, setMessage] = useState("");
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setMessage("Copied.");
    } catch {
      setMessage("Select the text below and copy it with your keyboard.");
    }
  }
  return <div className="copy-text">
    <div className="actions"><button type="button" onClick={() => void copy()} aria-label={`Copy ${label}`}>Copy</button>
      {message && <span role="status">{message}</span>}</div>
    <textarea readOnly aria-label={label} value={value} rows={Math.min(8, Math.max(2, value.split("\n").length))}
      onFocus={event => event.currentTarget.select()} />
  </div>;
}

function PortalPacket({ detail }: { detail: ApplicationDetail }) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const [confirming, setConfirming] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [reloadError, setReloadError] = useState<unknown>();
  const { application, draft } = detail;
  const source = detail.sources.find(item => item.id === draft?.selected_source_id && item.method === "external_portal");
  const url = httpsLink(source?.portal_url) ?? httpsLink(source?.listing_url);
  const query = applicationDetailQuery(api, application.id);
  const submitted = application.workflow_state === "portal_submitted";
  const stale = error instanceof ApiError && error.status === 409;

  async function markSubmitted() {
    if (!confirming || pending || stale || application.workflow_state !== "portal_ready" || !url || !draft?.cover_letter) return;
    setPending(true);
    setError(undefined);
    try {
      const updated = await api.json<Application>(`/applications/${application.id}/portal-submission`, {
        method: "POST", retryAfterRefresh: true, body: { expected_version: application.version },
      });
      cache.setQueryData<ApplicationDetail>(query.queryKey, { ...detail, application: updated });
      void cache.invalidateQueries({ queryKey: applicationListKey(api) });
    } catch (cause) {
      setError(cause);
    } finally { setPending(false); }
  }

  async function reload() {
    setPending(true);
    setReloadError(undefined);
    try {
      await cache.fetchQuery(query);
      setError(undefined);
      setConfirming(false);
      void cache.invalidateQueries({ queryKey: applicationListKey(api) });
    } catch (cause) { setReloadError(cause); } finally { setPending(false); }
  }

  if (submitted) return <p role="status">Submission recorded{application.applied_at && <> on <time dateTime={application.applied_at}>
    {new Date(application.applied_at).toLocaleString()}</time></>}.</p>;
  if (application.workflow_state !== "portal_ready") return <p>This application has moved out of the portal queue.</p>;
  return <>
    {url ? <p><a href={url} target="_blank" rel="noopener noreferrer">Open application portal</a> · {source?.platform}</p>
      : <p role="status">The selected portal is unavailable.</p>}
    <h3>Cover letter</h3>
    {draft?.cover_letter ? <CopyText label="cover letter" value={draft.cover_letter} /> : <p>The cover letter is unavailable.</p>}
    {!!draft?.answers.length && <>
      <h3>Application answers</h3>
      <ul className="portal-answers">{draft.answers.map(answer => <li key={answer.question}>
        <p><strong>{answer.question}</strong></p>
        {answer.answer === null ? <p>Answer this question in the portal.</p> : <CopyText label={answer.question} value={answer.answer} />}
      </li>)}</ul>
    </>}
    {detail.portal_assist && <PortalAssistance detail={detail} preview={detail.portal_assist} />}
    <Feedback error={error} />
    <Feedback error={reloadError} />
    {stale && <button type="button" disabled={pending} onClick={() => void reload()}>Load latest application</button>}
    <div className="review-note">
      {confirming ? <>
        <p>Confirm that you submitted this application on the employer's website.</p>
        <div className="actions">
          <button type="button" className="primary" autoFocus disabled={pending || stale} onClick={() => void markSubmitted()}>Confirm submission</button>
          <button type="button" disabled={pending} onClick={() => setConfirming(false)}>Cancel</button>
        </div>
      </> : <button type="button" className="primary" disabled={pending || stale || !url || !draft?.cover_letter}
        onClick={() => setConfirming(true)}>Mark submitted</button>}
    </div>
  </>;
}

function PortalDetail({ id }: { id: string }) {
  const api = useWorkspace();
  const published = useQuery({ ...applicationDetailQuery(api, id), refetchOnWindowFocus: false });
  return <Panel title={published.data ? `${published.data.application.company} · ${published.data.application.role}` : "Portal application"}>
    {published.isPending && <p role="status">Loading application materials…</p>}
    <Feedback error={published.error} retry={() => void published.refetch()} />
    {published.data && <PortalPacket key={published.data.application.version} detail={published.data} />}
  </Panel>;
}

export function PortalPage() {
  const queue = useApplicationQueue("portal_ready");
  const [selected, setSelected] = useState<string>();
  return <main className="workspace-main">
    <h1>Portal queue</h1>
    <div className="queue-layout">
      <QueueList queue={queue} title="Ready for manual submission" empty="No portal applications are waiting for submission."
        selected={selected} select={setSelected} />
      {selected && <PortalDetail key={selected} id={selected} />}
    </div>
  </main>;
}
