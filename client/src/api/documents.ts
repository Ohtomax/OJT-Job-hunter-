import type { CandidateApi } from "./candidate.ts";

export const formCategories = {
  application_form: "Form 1 · Application Form",
  letter_of_intent: "Form 2 · Letter of Intent",
  endorsement_letter: "Form 3 · Endorsement Letter",
  ojt_acceptance: "Form 4 · OJT Acceptance Form",
  training_agreement: "Form 5 · Practicum Training Agreement",
  work_extension_waiver: "Form 6 · Work Extension Waiver",
  dtr: "Form 7 · Daily Time Record",
  weekly_journal: "Form 8 · Weekly Journal",
  evaluation_form: "Form 9 · Evaluation Form",
  ojt_log_sheet: "Form 10 · OJT Log Sheet",
} as const;

export type FormCategory = keyof typeof formCategories;
export type DocumentStatus = "uploaded" | "checking" | "ready" | "failed";
export type OjtDocument = {
  id: string; category: FormCategory; purpose: "template" | "submission"; application_id: string | null;
  filename: string; media_type: string; size_bytes: number; sha256: string; created_at: string;
  status: DocumentStatus; failure_code: string | null;
};
export type DocumentRequirement = { id: string; category: FormCategory | null; label: string; source_quote: string };
export type DocumentSelection = { document_id: string; requirement_id: string | null };
export type ReviewedDocument = DocumentSelection & { selected_by: "ai" | "candidate"; selection_reason: string };
type DocumentPage = { items: OjtDocument[]; next_cursor: string | null };

export const documentListKey = (api: CandidateApi) => ["documents", api.owner];

export function documentListQuery(api: CandidateApi, filters: Record<string, string>) {
  return {
    queryKey: [...documentListKey(api), filters],
    initialPageParam: "",
    getNextPageParam: (page: DocumentPage) => page.next_cursor ?? undefined,
    queryFn: ({ pageParam, signal }: { pageParam: string; signal: AbortSignal }) => {
      const query = new URLSearchParams(filters);
      if (pageParam) query.set("cursor", pageParam);
      return api.json<DocumentPage>(`/documents?${query}`, { signal });
    },
  };
}

export function documentDetailsQuery(api: CandidateApi, id: string) {
  return { queryKey: ["document", api.owner, id], queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.json<OjtDocument>(`/documents/${id}`, { signal }) };
}

export const documentStatus: Record<DocumentStatus, string> = {
  uploaded: "Waiting for safety checks", checking: "Checking file", ready: "Ready", failed: "Safety check failed",
};

const documentFailures: Record<string, string> = {
  encrypted_file: "Upload a copy that opens without a password.",
  unsafe_document: "Upload a clean copy of this document.",
  inspection_failed: "Try a smaller or freshly exported PDF or DOCX.",
  inspection_unavailable: "Safety checks were unavailable. Upload another copy to retry.",
};

export const documentFailureMessage = (code: string | null) =>
  documentFailures[code ?? ""] ?? "Upload another copy of the file.";

export function documentSize(bytes: number) {
  return bytes >= 1024 * 1024 ? `${(bytes / (1024 * 1024)).toFixed(1)} MiB` : `${Math.max(1, Math.round(bytes / 1024))} KiB`;
}
