import { useEffect, useRef, useState } from "react";
import { ApiError } from "../../api/candidate.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";
import { Icon } from "../../components/ui/icon.tsx";

const contentType = { csv: "text/csv", xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet" };
type Format = keyof typeof contentType;
const interrupted = () => new Error("The download was interrupted. Retry to generate a fresh export.");

export function ExportControls({ filters }: { filters: Record<string, string> }) {
  const api = useWorkspace();
  const request = useRef<AbortController | null>(null);
  const [pending, setPending] = useState<Format>();
  const [failure, setFailure] = useState<{ error: unknown; format: Format }>();
  const [notice, setNotice] = useState("");
  useEffect(() => () => request.current?.abort(), []);

  async function download(format: Format) {
    if (pending) return;
    const active = new AbortController();
    request.current = active;
    setPending(format);
    setFailure(undefined);
    setNotice("");
    try {
      const params = new URLSearchParams({ ...filters, format });
      const response = await api.request(`/exports/applications?${params}`, { signal: active.signal });
      const type = response.headers.get("Content-Type")?.split(";")[0].trim().toLowerCase();
      const length = Number(response.headers.get("Content-Length"));
      if (type !== contentType[format] || !Number.isSafeInteger(length) || length < 1) {
        await response.body?.cancel();
        throw interrupted();
      }
      const file = await response.blob();
      if (file.size !== length) throw interrupted();
      if (active.signal.aborted) return;
      const url = URL.createObjectURL(file);
      const link = document.createElement("a");
      link.href = url;
      link.download = `applications.${format}`;
      try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(url), 30_000); }
      setNotice(`${format.toUpperCase()} download started.`);
    } catch (error) {
      if (!active.signal.aborted) setFailure({ error: error instanceof TypeError ? interrupted() : error, format });
    } finally {
      if (!active.signal.aborted) setPending(undefined);
    }
  }

  const overflow = failure?.error instanceof ApiError && failure.error.code === "export_limit_exceeded";
  return <div className="tracker-export">
    <div className="actions" aria-label="Spreadsheet exports" role="group">
      <button type="button" disabled={!!pending} onClick={() => void download("csv")}><Icon name="download" />Export CSV</button>
      <button type="button" disabled={!!pending} onClick={() => void download("xlsx")}><Icon name="download" />Export XLSX</button>
    </div>
    {pending && <p role="status">Preparing {pending.toUpperCase()} export…</p>}
    {notice && <p role="status">{notice}</p>}
    {overflow ? <p role="alert" className="feedback">Narrow your filters to export at most 10,000 applications.</p>
      : failure && <Feedback error={failure.error} retry={() => void download(failure.format)} />}
  </div>;
}
