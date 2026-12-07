import { useEffect, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { documentDetailsQuery, documentFailureMessage, documentListKey, documentStatus, formCategories,
  type DocumentStatus, type FormCategory, type OjtDocument } from "../../api/documents.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";

const finished = (status: DocumentStatus | undefined) => status === "ready" || status === "failed";

export function DocumentUploadForm({ applicationId }: { applicationId?: string }) {
  const api = useWorkspace();
  const cache = useQueryClient();
  const [latest, setLatest] = useState<OjtDocument>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>();
  const [attemptId, setAttemptId] = useState(() => crypto.randomUUID());
  const active = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => active.current?.abort(), []);
  const checked = useQuery({ ...documentDetailsQuery(api, latest?.id ?? ""), enabled: !!latest,
    initialData: latest, refetchInterval: query => finished(query.state.data?.status) ? false : 2_000 });
  const document = checked.data;
  const terminal = finished(document?.status);
  useEffect(() => {
    if (document?.id && terminal) void cache.invalidateQueries({ queryKey: documentListKey(api) });
  }, [api, cache, document?.id, terminal]);

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const fields = new FormData(form);
    const file = fields.get("file");
    if (!(file instanceof File) || file.size === 0 || file.size > 10 * 1024 * 1024) {
      setError(new Error("Choose a PDF or DOCX file up to 10 MiB."));
      return;
    }
    fields.set("document_id", attemptId);
    if (applicationId) {
      fields.set("application_id", applicationId);
      fields.set("purpose", "submission");
    }
    const request = new AbortController();
    active.current = request;
    setPending(true);
    setError(undefined);
    try {
      const stored = await api.json<OjtDocument>("/documents", { method: "POST", body: fields,
        signal: request.signal, retryAfterRefresh: true });
      if (request.signal.aborted) return;
      setLatest(stored);
      form.reset();
      setAttemptId(crypto.randomUUID());
      void cache.invalidateQueries({ queryKey: documentListKey(api) });
    } catch (cause) {
      if (!request.signal.aborted) setError(cause);
    } finally {
      if (!request.signal.aborted) setPending(false);
    }
  }

  return <>
    <form onSubmit={upload} onChange={() => setAttemptId(crypto.randomUUID())}>
      <label>Form category<select name="category" required defaultValue="" disabled={pending}>
        <option value="">Choose a form</option>
        {(Object.keys(formCategories) as FormCategory[]).map(category => <option key={category} value={category}>
          {formCategories[category]}</option>)}
      </select></label>
      {!applicationId && <label>Document purpose<select name="purpose" defaultValue="template" disabled={pending}>
        <option value="template">Template</option><option value="submission">Submission document</option>
      </select></label>}
      <label>OJT file<input type="file" name="file" accept=".pdf,.docx" required disabled={pending} /></label>
      <small>{applicationId ? "This upload belongs to this application. " : "Choose Submission document for files ready to attach. "}
        PDF or DOCX, up to 10 MiB.</small>
      <button type="submit" disabled={pending}>{pending ? "Uploading…" : "Upload document"}</button>
    </form>
    <Feedback error={error} />
    <Feedback error={checked.error} retry={() => void checked.refetch()} />
    {document && <p role="status">{document.filename} · {documentStatus[document.status]}
      {document.status === "failed" && ` · ${documentFailureMessage(document.failure_code)}`}</p>}
  </>;
}
