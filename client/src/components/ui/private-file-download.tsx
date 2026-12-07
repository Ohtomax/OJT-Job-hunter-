import { useEffect, useRef, useState } from "react";
import { httpsLink } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "./feedback.tsx";

export function PrivateFileDownload({ path, filename }: { path: string; filename: string }) {
  const api = useWorkspace();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const request = useRef<AbortController | null>(null);
  useEffect(() => () => request.current?.abort(), [path]);

  async function download() {
    setPending(true);
    setError(undefined);
    const active = new AbortController();
    request.current = active;
    try {
      const { url, expires_at } = await api.json<{ url: string; expires_at: string }>(path, { signal: active.signal });
      if (active.signal.aborted) return;
      const href = httpsLink(url);
      if (!href || !(Date.parse(expires_at) > Date.now())) throw new Error("The download link is unavailable. Try again.");
      const link = document.createElement("a");
      link.href = href;
      link.download = filename;
      link.referrerPolicy = "no-referrer";
      link.click();
    } catch (cause) {
      if (!active.signal.aborted) setError(cause);
    } finally {
      if (!active.signal.aborted) setPending(false);
    }
  }

  return <div><button type="button" disabled={pending} onClick={() => void download()} aria-label={`Download ${filename}`}>
    {pending ? "Preparing…" : "Download"}</button><Feedback error={error} /></div>;
}
