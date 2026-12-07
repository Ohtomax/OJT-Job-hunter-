import { useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { documentListQuery, documentSize, formCategories, type DocumentRequirement, type DocumentSelection,
  type OjtDocument, type ReviewedDocument } from "../../api/documents.ts";
import type { ApplicationFile } from "../../api/applications.ts";
import { useWorkspace } from "../../app/workspace.tsx";
import { Feedback } from "../../components/ui/feedback.tsx";

export function ReviewDocuments({ applicationId, requirements, selections, saved, files, disabled, onChange }: {
  applicationId: string;
  requirements: DocumentRequirement[];
  selections: DocumentSelection[];
  saved: ReviewedDocument[];
  files: ApplicationFile[];
  disabled: boolean;
  onChange: (next: DocumentSelection[]) => void;
}) {
  const api = useWorkspace();
  const [expanded, setExpanded] = useState(requirements.length > 0 || selections.length > 0);
  const [extra, setExtra] = useState("");
  const library = useInfiniteQuery({ ...documentListQuery(api, { application_id: applicationId,
    purpose: "submission", status: "ready", limit: "100" }), enabled: expanded });
  const documents = library.data?.pages.flatMap(page => page.items) ?? [];
  const selected = new Set(selections.map(selection => selection.document_id));

  function replace(requirementId: string, documentId: string) {
    const existing = selections.findIndex(selection => selection.requirement_id === requirementId);
    if (!documentId) {
      onChange(selections.filter(selection => selection.requirement_id !== requirementId));
    } else if (existing < 0) {
      onChange([...selections, { document_id: documentId, requirement_id: requirementId }]);
    } else {
      onChange(selections.map((selection, index) => index === existing ? { ...selection, document_id: documentId } : selection));
    }
    if (documentId === extra) setExtra("");
  }

  const getFile = (id: string) => files.find(file => file.file_id === id);
  const optionLabel = (file: OjtDocument) => `${file.filename} · ${documentSize(file.size_bytes)} · ${new Date(file.created_at).toLocaleString()}`;
  const fileLabel = (id: string) => documents.find(file => file.id === id)?.filename ?? getFile(id)?.filename ?? "Saved document";
  const extraOptions = documents.filter(file => !selected.has(file.id));
  const extras = selections.filter(selection => selection.requirement_id === null);

  return <details className="review-documents" open={expanded} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>OJT attachments{requirements.length > 0 && ` · ${requirements.length} required`}</summary>
    {library.isPending && expanded && <p role="status">Loading ready documents…</p>}
    <Feedback error={library.error} retry={() => void library.refetch()} />
    {requirements.map(requirement => {
      const current = selections.find(selection => selection.requirement_id === requirement.id)?.document_id ?? "";
      const origin = saved.find(selection => selection.document_id === current && selection.requirement_id === requirement.id);
      const options = documents.filter(file => (!requirement.category || file.category === requirement.category)
        && (file.id === current || !selected.has(file.id)));
      return <fieldset key={requirement.id} disabled={disabled}>
        <legend>{requirement.label}</legend>
        <blockquote>{requirement.source_quote}</blockquote>
        <label>{`File for ${requirement.label}`}<select value={current}
          onChange={event => replace(requirement.id, event.target.value)} disabled={!current && selections.length >= 10}>
          <option value="">Choose a ready document</option>
          {current && !options.some(file => file.id === current) && <option value={current}>{fileLabel(current)}</option>}
          {options.map(file => <option key={file.id} value={file.id}>{optionLabel(file)}</option>)}
        </select></label>
        {origin && <small>{origin.selected_by === "ai" ? "AI suggestion" : "Candidate selection"} · {origin.selection_reason}</small>}
        {!current && <small>Required before approval.{options.length === 0 && " Upload a matching submission document."}</small>}
      </fieldset>;
    })}
    {extras.map(selection => <div className="actions" key={selection.document_id}>
      <span>{fileLabel(selection.document_id)} · Optional</span>
      <button type="button" disabled={disabled} onClick={() => onChange(selections.filter(item => item.document_id !== selection.document_id))}
        aria-label={`Remove ${fileLabel(selection.document_id)}`}>Remove</button>
    </div>)}
    <div className="document-picker">
      <label>Optional attachment<select value={extra} disabled={disabled || selections.length >= 10}
        onChange={event => setExtra(event.target.value)}>
        <option value="">Choose a ready document</option>
        {extraOptions.map(file => <option key={file.id} value={file.id}>{formCategories[file.category]} · {optionLabel(file)}</option>)}
      </select></label>
      <button type="button" disabled={disabled || !extraOptions.some(file => file.id === extra) || selections.length >= 10}
        onClick={() => { onChange([...selections, { document_id: extra, requirement_id: null }]); setExtra(""); }}>Add attachment</button>
    </div>
    {library.hasNextPage && <button type="button" disabled={library.isFetching} onClick={() => void library.fetchNextPage()}>
      Load more eligible documents</button>}
  </details>;
}
