import { useState } from "react";
import { ChatgptControls, useChatgptConnection } from "../../components/ui/chatgpt-controls.tsx";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";

type Excerpt = { id: string; text: string };
type Preview = { confirmation: string; input: { role: string; company: string; requirements: Excerpt[]; cv_evidence: Excerpt[] } };
type Suggestion = { cover_letter: string | null; inline: boolean; matches: { requirement: string; cv_evidence: string }[]; unmatched_requirements: string[] };

export function ChatgptDraft({ applicationId, sourceId, version, disabled, onUse }: {
  applicationId: string; sourceId: string; version: number; disabled: boolean;
  onUse: (letter: string, inline: boolean) => void;
}) {
  const api = useWorkspace();
  const connection = useChatgptConnection();
  const [expanded, setExpanded] = useState(false);
  const [error, setError] = useState<unknown>();
  const [pending, setPending] = useState(false);
  const [preview, setPreview] = useState<Preview>();
  const [suggestion, setSuggestion] = useState<Suggestion>();
  const [used, setUsed] = useState(false);

  async function perform(action: () => Promise<void>) {
    setPending(true);
    setError(undefined);
    try { await action(); } catch (cause) { setError(cause); } finally { setPending(false); }
  }

  async function loadPreview() {
    setPreview(undefined);
    setSuggestion(undefined);
    setUsed(false);
    setPreview(await api.json<Preview>(`/applications/${applicationId}/chatgpt-preview`, {
      method: "POST", body: { expected_version: version, selected_source_id: sourceId },
    }));
  }

  async function generate(confirmed: Preview) {
    setPreview(undefined);
    try {
      setSuggestion(await api.json<Suggestion>(`/applications/${applicationId}/chatgpt-draft`, {
        method: "POST", body: { expected_version: version, selected_source_id: sourceId, confirmation: confirmed.confirmation },
      }));
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "chatgpt_disconnected") await connection.refetch();
      throw cause;
    }
  }

  const status = connection.data;
  if (!status?.enabled) return null;
  const busy = pending || disabled || connection.isFetching;
  return <div className="review-note">
    <button type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>Draft with ChatGPT Plus</button>
    {expanded && <div>
      {!status.connected && <p>Connect your ChatGPT account to analyze this posting and suggest a cover letter.</p>}
      <div className="actions">
        <ChatgptControls disabled={busy} onDisconnect={() => {
          setPreview(undefined);
          setSuggestion(undefined);
          setUsed(false);
        }} />
        {status.connected && !preview && <button type="button" disabled={!sourceId || busy}
          onClick={() => void perform(loadPreview)}>Preview excerpts</button>}
      </div>
      {preview && <>
        <p>Only the excerpts below will be shared with OpenAI for this suggestion.</p>
        <p><strong>{preview.input.role}</strong> at {preview.input.company}</p>
        <h4>Posting excerpts</h4>
        <ul>{preview.input.requirements.map(excerpt => <li key={excerpt.id}>{excerpt.text}</li>)}</ul>
        <h4>CV excerpts</h4>
        <ul>{preview.input.cv_evidence.map(excerpt => <li key={excerpt.id}>{excerpt.text}</li>)}</ul>
        <div className="actions">
          <button type="button" className="primary" disabled={busy} onClick={() => void perform(() => generate(preview))}>Generate with my ChatGPT plan</button>
          <button type="button" onClick={() => setPreview(undefined)}>Cancel preview</button>
        </div>
      </>}
      {suggestion && <>
        {suggestion.matches.length > 0 && <><h4>CV matches</h4><ul>{suggestion.matches.map(match => <li key={match.requirement}>
          <strong>{match.requirement}</strong><blockquote>{match.cv_evidence}</blockquote>
        </li>)}</ul></>}
        {suggestion.unmatched_requirements.length > 0 && <details><summary>Other posting excerpts</summary>
          <ul>{suggestion.unmatched_requirements.map(excerpt => <li key={excerpt}>{excerpt}</li>)}</ul></details>}
        {suggestion.cover_letter ? <>
          <h4>Suggested cover letter</h4><p className="mail-text">{suggestion.cover_letter}</p>
          <button type="button" disabled={busy || used} onClick={() => {
            if (suggestion.cover_letter) onUse(suggestion.cover_letter, suggestion.inline);
            setUsed(true);
          }}>{used ? "Added to editor" : suggestion.inline ? "Use in cover letter and email body" : "Use in cover letter"}</button>
        </> : <p role="status">ChatGPT found no clear CV matches in these excerpts. You can still edit the draft yourself.</p>}
      </>}
      {pending && <p role="status">Working…</p>}
      <Feedback error={error} />
    </div>}
  </div>;
}
