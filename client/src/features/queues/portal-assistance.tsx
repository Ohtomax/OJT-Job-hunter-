import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { applicationDetailQuery, applicationListKey, type ApplicationDetail } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";

type ReviewSession = { phase: "opening" | "handoff" | "stopped"; reason: string | null; expires_at: string };
const stopMessages: Record<string, string> = {
  form_changed: "The form changed.",
  autosave_unverified: "The form may save changes before review.",
  upload_required: "The form requests an upload.",
  declaration_required: "The form contains a declaration.",
  login_required: "The form requires sign-in.",
  unknown_field: "The form contains a question outside the reviewed fields.",
  display_unavailable: "The visible browser could not open.",
  draft_changed: "The draft or source changed.",
  expired: "The review session expired.",
  database_unavailable: "The workspace could not verify this draft.",
  window_closed: "The review window closed.",
};

export function PortalAssistance({ detail, preview }: {
  detail: ApplicationDetail; preview: NonNullable<ApplicationDetail["portal_assist"]>;
}) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [answer, setAnswer] = useState(preview.answer ?? "");
  const [session, setSession] = useState("");
  const [notice, setNotice] = useState("");
  const { application, draft } = detail;
  const base = `/applications/${application.id}`;
  const endpoint = `${base}/portal-assist`;
  const sessionPath = `${endpoint}/${session}`;
  const status = useQuery({
    queryKey: ["portal-assist", api.owner, application.id, session], enabled: Boolean(session),
    queryFn: ({ signal }) => api.json<ReviewSession>(sessionPath, { signal }),
    refetchInterval: query => query.state.error || query.state.data?.phase === "stopped" ? false : 1_000,
    refetchOnWindowFocus: "always",
  });
  const save = useMutation({
    mutationFn: () => api.json<Pick<ApplicationDetail, "application" | "draft">>(`${base}/draft`, {
      method: "PATCH", body: { expected_version: application.version, answers: [{ question: preview.question, answer: answer || null }] },
    }),
    onSuccess: async () => {
      await cache.invalidateQueries({ queryKey: applicationDetailQuery(api, application.id).queryKey });
      await cache.invalidateQueries({ queryKey: applicationListKey(api) });
    },
  });
  const start = useMutation({
    mutationFn: () => api.json<{ session_id: string }>(endpoint, {
      method: "POST", body: { expected_version: application.version, draft_id: draft?.id },
    }),
    onSuccess: result => { setSession(result.session_id); setNotice(""); },
  });
  const cancel = useMutation({
    mutationFn: () => api.request(sessionPath, { method: "DELETE" }),
    onSuccess: () => { setSession(""); setNotice("Assisted review closed."); },
  });
  const current = status.data;
  const busy = start.isPending || cancel.isPending || save.isPending;
  const saved = (preview.answer ?? "") === answer;

  return <div className="review-note">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>Preview assisted review</button>
    {expanded && <>
      <h3>Simulated portal review</h3>
      <p>Destination <code>{preview.url}</code> · Form {preview.form_version}</p>
      <label>{preview.question}<select disabled={busy || !!session} value={answer} onChange={event => setAnswer(event.target.value)}>
        <option value="">Unknown · leave blank</option>
        {preview.options.map(option => <option key={option}>{option}</option>)}
      </select></label>
      {!!draft?.evidence.length && <details><summary>CV evidence in this draft</summary><ul>
        {draft.evidence.map((entry, index) => <li key={index}>{entry.claim} · {entry.cv_reference}</li>)}
      </ul></details>}
      <p>Review the saved answer against your CV. The simulated form opens in a separate window on this Mac.</p>
      {!saved && <button type="button" disabled={busy} onClick={() => save.mutate()}>Save answer to draft</button>}
      {saved && !answer && <p>Use the copy tools or save a supported answer before starting assistance.</p>}
      <Feedback error={save.error ?? start.error ?? cancel.error ?? status.error} />
      {notice && <p role="status">{notice}</p>}
      {session ? <>
        <p role="status">{current?.phase === "handoff" ? "Review the answer in the browser window."
          : current?.phase === "stopped" ? `${stopMessages[current.reason ?? ""] ?? "Assisted review stopped."} Copy tools are available.`
            : "Opening the visible browser…"}</p>
        {!status.error && <button type="button" disabled={busy} onClick={() => cancel.mutate()}>Close assisted review</button>}
        {status.error && <button type="button" onClick={() => setSession("")}>Dismiss session status</button>}
      </> : <button type="button" className="primary" disabled={busy || !draft || !answer || !saved}
        onClick={() => start.mutate()}>Start assisted review</button>}
    </>}
  </div>;
}
