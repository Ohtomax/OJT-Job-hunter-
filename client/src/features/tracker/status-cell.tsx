import { useState, type FormEvent } from "react";
import type { Application } from "../../api/applications.ts";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";
import { outcomeLabel } from "./tracker-labels.ts";

type StatusOverride = Application["status_override"];

export function StatusCell({ row, refresh }: { row: Application; refresh: () => Promise<void> }) {
  const api = useWorkspace();
  const [edit, setEdit] = useState<{ version: number; value: StatusOverride }>();
  const [error, setError] = useState<unknown>();
  const [reloadError, setReloadError] = useState<unknown>();
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState("");
  const [confirmed, setConfirmed] = useState<Application>();
  const displayed = confirmed && confirmed.version > row.version ? confirmed : row;
  const editable = displayed.workflow_state === "sent" || displayed.workflow_state === "portal_submitted";
  const stale = (error instanceof ApiError && error.status === 409) || (!!edit && edit.version !== displayed.version);
  const subject = `${row.company} · ${row.role}`;

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!edit || pending || stale || !editable) return;
    setPending(true);
    setError(undefined);
    setNotice("");
    try {
      const updated = await api.json<Application>(`/applications/${row.id}/status`, { method: "PATCH", retryAfterRefresh: true,
        body: { expected_version: edit.version, status_override: edit.value } });
      setConfirmed(updated);
      setEdit(undefined);
      setNotice("Status saved.");
      await refresh().catch(setReloadError);
    } catch (cause) { setError(cause); } finally { setPending(false); }
  }

  async function reload() {
    setPending(true);
    setReloadError(undefined);
    try {
      await refresh();
      setEdit(undefined);
      setError(undefined);
    } catch (cause) { setReloadError(cause); } finally { setPending(false); }
  }

  return <div className="status-cell">
    <span>{outcomeLabel[displayed.status]}</span>
    {displayed.status_override && <small>Manual override</small>}
    {notice && <small role="status">{notice}</small>}
    {edit ? <form onSubmit={save}>
      <select value={edit.value ?? ""} aria-label={`Outcome for ${subject}`} disabled={pending || stale}
        onChange={event => setEdit({ ...edit, value: (event.target.value || null) as StatusOverride })}>
        <option value="">Use tracked outcome</option>
        {Object.entries(outcomeLabel).filter(([value]) => value !== "prospect").map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      <div className="actions">
        {stale ? <button type="button" disabled={pending} onClick={() => void reload()}>Reload latest rows</button>
          : <button type="submit" disabled={pending || edit.value === displayed.status_override}>Save</button>}
        <button type="button" disabled={pending} onClick={() => { setEdit(undefined); setError(undefined); }}>Cancel</button>
      </div>
    </form> : editable && <button type="button" disabled={pending} aria-label={`Edit status for ${subject}`}
      onClick={() => { setNotice(""); setEdit({ version: displayed.version, value: displayed.status_override }); }}>Edit status</button>}
    {stale && !error && <p role="alert">This application changed. Reload the latest rows before editing.</p>}
    <Feedback error={error} />
    <Feedback error={reloadError} retry={() => void reload()} />
  </div>;
}
