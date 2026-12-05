import type { CandidateApi } from "./candidate.ts";

export type Workflow = "draft_pending" | "needs_review" | "queued" | "sending" | "delivery_unknown" | "sent" | "portal_ready" | "portal_submitted" | "closed";
export type Outcome = "prospect" | "applied" | "replied" | "interview_invite" | "assessment" | "rejected" | "withdrawn";
export type ApplicationMethod = "direct_email" | "external_portal";
export type Due = "overdue" | "today" | "upcoming" | "none";
export type Application = {
  id: string; version: number; company: string; role: string; platforms: string[]; method: ApplicationMethod | null;
  rule_id: string; match_score: number; workflow_state: Workflow; status: Outcome; status_override: Exclude<Outcome, "prospect"> | null;
  applied_at: string | null; follow_up_due_at: string | null; due: Due; created_at: string;
  review_flags: string[]; hold_reason: string | null;
};
export type ApplicationPage = { items: Application[]; next_cursor: string | null };
export type ApplicationSource = {
  id: string; platform: string; listing_url: string | null; method: ApplicationMethod | null; title: string; company: string;
  description: string; location: string | null; work_mode: string | null; recruiter_email: string | null; portal_url: string | null;
  subject_instruction: string | null; letter_required: boolean | null; observed_at: string;
};
export type ApplicationFile = {
  file_id: string; kind: "cv" | "cover_letter"; filename: string; media_type: string; size_bytes: number; sha256: string;
};
export type ApplicationDraft = {
  id: string; revision: number; selected_source_id: string; cv_version_id: string; recipient: string | null;
  subject: string | null; body: string | null; cover_letter: string | null; answers: { question: string; answer: string | null }[];
  evidence: { claim: string; cv_reference: string; posting_excerpt: string }[]; files: ApplicationFile[]; created_at: string;
};
export type ApplicationDetail = {
  application: Application; draft: ApplicationDraft | null; sources: ApplicationSource[];
  prior_applications: { id: string; company: string; role: string; applied_at: string }[];
};

export const applicationListKey = (api: CandidateApi) => ["applications", api.owner];
export function applicationDetailQuery(api: CandidateApi, id: string) {
  return { queryKey: ["application", api.owner, id], queryFn: ({ signal }: { signal: AbortSignal }) =>
    api.json<ApplicationDetail>(`/applications/${id}`, { signal }) };
}

export function readApplications(api: CandidateApi, filters: Record<string, string>, cursor: string, signal: AbortSignal) {
  const query = new URLSearchParams(filters);
  if (cursor) query.set("cursor", cursor);
  return api.json<ApplicationPage>(`/applications?${query}`, { signal });
}

export function httpsLink(value: string | null | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
