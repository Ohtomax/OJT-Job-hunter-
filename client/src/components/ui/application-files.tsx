import type { ApplicationFile } from "../../api/applications.ts";
import { PrivateFileDownload } from "./private-file-download.tsx";

export function ApplicationFiles({ id, files }: { id: string; files: ApplicationFile[] }) {
  if (!files.length) return null;
  return <ul className="resource-list" aria-label="Application attachments">{files.map(file => <li key={file.file_id}>
    <div><strong>{file.filename}</strong><p>{file.kind === "cv" ? `CV version ${file.file_id}`
      : file.kind === "cover_letter" ? "Cover letter PDF" : "OJT document"}</p></div>
    <PrivateFileDownload path={`/applications/${id}/files/${file.file_id}`} filename={file.filename} />
  </li>)}</ul>;
}
