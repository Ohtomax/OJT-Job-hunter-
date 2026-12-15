import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { documentFailureMessage, documentListQuery, documentSize, documentStatus, formCategories,
  type FormCategory } from "../../api/documents.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { EmptyState, Feedback, Panel } from "../../components/ui/feedback.tsx";
import { PrivateFileDownload } from "../../components/ui/private-file-download.tsx";
import { DocumentUploadForm } from "./document-upload-form.tsx";

export function DocumentsPage() {
  const api = useWorkspace();
  const [category, setCategory] = useState("");
  const [purpose, setPurpose] = useState("");
  const library = useInfiniteQuery({ ...documentListQuery(api, {
    ...(category ? { category } : {}), ...(purpose ? { purpose } : {}),
  }), refetchInterval: query => query.state.data?.pages.some(page => page.items.some(file =>
    file.status === "uploaded" || file.status === "checking")) ? 3_000 : false });
  const files = library.data?.pages.flatMap(page => page.items) ?? [];

  return <main className="workspace-main">
    <h1>OJT Documents</h1>
    <div className="settings-grid documents-layout">
      <Panel title="Upload a document" icon="upload"><DocumentUploadForm /></Panel>
      <Panel title="Your documents" icon="documents">
        <div className="filter-fields">
          <label>Filter by form<select value={category} onChange={event => setCategory(event.target.value)}>
            <option value="">All forms</option>
            {(Object.keys(formCategories) as FormCategory[]).map(item => <option key={item} value={item}>{formCategories[item]}</option>)}
          </select></label>
          <label>Filter by purpose<select value={purpose} onChange={event => setPurpose(event.target.value)}>
            <option value="">All purposes</option><option value="template">Templates</option>
            <option value="submission">Submission documents</option>
          </select></label>
        </div>
        {library.isPending && <p role="status">Loading documents…</p>}
        <Feedback error={library.error} retry={() => void library.refetch()} />
        {library.isSuccess && !files.length && <EmptyState icon="file">{category || purpose ? "No documents match these filters." : "Upload your first OJT form."}</EmptyState>}
        {!!files.length && <ul className="resource-list" aria-label="OJT document library">{files.map(file => <li key={file.id}>
          <div><strong>{file.filename}</strong><p>{formCategories[file.category]}</p>
            <p>{file.purpose === "template" ? "Template" : file.application_id ? "For one application" : "Submission document"}
              {` · ${documentSize(file.size_bytes)} · ${new Date(file.created_at).toLocaleDateString()}`}</p>
            <p aria-live="polite">{documentStatus[file.status]}</p>
            {file.status === "failed" && <small>{documentFailureMessage(file.failure_code)}</small>}</div>
          {file.status === "ready" && <PrivateFileDownload path={`/documents/${file.id}/file`} filename={file.filename} />}
        </li>)}</ul>}
        {library.hasNextPage && <button type="button" disabled={library.isFetching} onClick={() => void library.fetchNextPage()}>
          Load older documents</button>}
      </Panel>
    </div>
  </main>;
}
