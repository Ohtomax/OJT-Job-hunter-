import { useEffect, useRef, useState } from "react";
import { httpsLink, type ApplicationFile } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "./feedback.tsx";

export function ApplicationFiles({ id, files }: { id: string; files: ApplicationFile[] }) {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), []);

  async function download(file: ApplicationFile) {
    setPending(true);
    setError(undefined);
    const active = new AbortController();
    request.current = active;
    try {
      const { url, expires_at } = await api.json<{ url: string; expires_at: string }>(`/applications/${id}/files/${file.file_id}`, { signal: active.signal });
      if (active.signal.aborted) return;
      const href = httpsLink(url);
      if (!href || !(Date.parse(expires_at) > Date.now())) throw new Error("The download link is unavailable. Try again.");
      const link = document.createElement("a");
      link.href = href;
      link.download = file.filename;
      link.referrerPolicy = "no-referrer";
      link.click();
    } catch (cause) {
      if (!active.signal.aborted) setError(cause);
    } finally {
      if (!active.signal.aborted) setPending(false);
    }
  }

  if (!files.length) return null;
  return <>
    <ul className="resource-list" aria-label="Application attachments">{files.map(file => <li key={file.file_id}>
      <div><strong>{file.filename}</strong><p>{file.kind === "cv" ? `CV version ${file.file_id}` : "Cover letter PDF"}</p></div>
      <button type="button" disabled={pending} onClick={() => void download(file)} aria-label={`Download ${file.filename}`}>Download</button>
    </li>)}</ul>
    <Feedback error={error} />
  </>;
}
