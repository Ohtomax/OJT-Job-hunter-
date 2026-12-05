import type { ReactNode } from "react";
import { ApiError } from "../../api/candidate.ts";

export function Feedback({ error, retry }: { error: unknown; retry?: () => void }) {
  if (!error) return null;
  return <div className="feedback" role="alert">
    <span>{error instanceof TypeError ? "The network request failed. Try again." :
      error instanceof Error ? error.message : "The request could not be completed."}</span>
    {retry && <button type="button" onClick={retry}>Retry</button>}
  </div>;
}

export function FieldError({ error, field }: { error: unknown; field: string }) {
  const messages = error instanceof ApiError ? error.fields[field] : undefined;
  return messages?.length ? <span className="field-error" role="alert">{messages.join(" ")}</span> : null;
}

export function Panel({ title, children }: { title: string; children: ReactNode }) {
  return <section className="panel"><h2>{title}</h2>{children}</section>;
}
