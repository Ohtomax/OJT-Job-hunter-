import type { PoolClient } from "pg";
import type { DocumentRequirement, PostingInstructions } from "@ojt-job-hunter/domain";
import { HttpError } from "../../http/errors.js";
import { publicApplicationRow } from "./tracker-repository.js";

type Method = "direct_email" | "external_portal" | null;
export type Answer = { question: string; answer: string | null };
export type Citation = { claim: string; cv_reference: string; posting_excerpt: string };
export type ReviewSource = PostingInstructions & {
  version: string;
  id: string; content_hash: string; company: string; application_method: Method; portal_url: string | null; listing_url: string | null;
  conflicts?: [string, string][]; candidate_selected_source?: boolean;
  instructions: PostingInstructions["instructions"] & { questions?: { question: string }[] };
};
type ReviewDraft = {
  id: string; source_id: string; source_snapshot: ReviewSource; subject: string | null; recipient: string | null;
  body_text: string | null; cover_letter_text: string | null; letter_size: number | null;
  portal_answers: Answer[]; claim_citations: Citation[]; review_flags: string[];
  document_requirements?: DocumentRequirement[];
  document_review_required?: boolean;
  document_count?: number;
};
export type ReviewContext = {
  full_name: string | null; cv: unknown; source: ReviewSource; requires_distinct_vacancy: boolean;
  rule_current: boolean; draft: ReviewDraft | null;
  baseline: Pick<ReviewDraft, "body_text" | "cover_letter_text" | "claim_citations"> | null;
};
export type LetterContext = Pick<ReviewContext, "cv" | "full_name" | "baseline" | "requires_distinct_vacancy"> & {
  source: Omit<ReviewSource, "id" | "content_hash" | "version" | "listing_url" | "portal_url">;
};
export type Artifact = { object_key: string; byte_size: string; sha256: Buffer };

export function assertReviewResult(result: string | undefined): void {
  switch (result) {
    case "ok": return;
    case "missing": throw new HttpError(404, "application_not_found", "This application could not be found.");
    case "version": throw new HttpError(409, "version_conflict", "This application changed. Refresh and try again.");
    case "state": throw new HttpError(409, "application_state_conflict", "The current application state does not allow this action.");
    case "source": throw new HttpError(422, "source_unavailable", "Select a current published application source and review the draft.");
    case "source_conflict": throw new HttpError(422, "source_conflict", "Select and review the posting whose instructions you want to use.");
    case "files": throw new HttpError(422, "invalid_application_files", "One or more application files could not be verified.");
    case "invalid_documents": throw new HttpError(422, "invalid_document_selection", "Check the selected OJT documents and attachment limits.");
    case "required_documents_missing": throw new HttpError(422, "required_documents_missing", "Select a ready file for each required OJT document.");
    case "distinct": throw new HttpError(422, "distinct_vacancy_required", "Confirm that this draft is for a different vacancy.", {
      confirm_distinct_vacancy: ["Confirm this is a different vacancy before approving the draft."],
    });
    case "unresolved": throw new HttpError(422, "review_unresolved", "Resolve the draft’s outstanding review requirements before approving.");
    default: throw new HttpError(503, "review_unavailable", "Application review is temporarily unavailable.");
  }
}

export async function readReviewContext(db: PoolClient, id: string, version: number, action: "edit" | "approve", {
  source = null, draft = null,
}: { source?: string | null; draft?: string | null } = {}) {
  const { rows } = await db.query<{ context: ReviewContext & { result: string } }>(
    "select app.review_context($1,$2,$3,$4,$5) as context", [id, version, source, action, draft],
  );
  const context = rows[0].context;
  assertReviewResult(context.result);
  if (action === "approve" && context.draft) {
    const { rows: [row] } = await db.query<{ count: number }>(
      "select count(*)::integer from app.draft_documents where application_id = $1 and draft_id = $2", [id, draft],
    );
    context.draft.document_count = row.count;
  }
  return context;
}

export async function reserveReviewPdf(db: PoolClient, id: string, version: number, source: ReviewSource, draft: string, actor: string) {
  const { rows } = await db.query<{ path: string | null }>(
    "select app.reserve_review_pdf($1,$2,$3,$4,$5,$6) as path", [id, version, source.id, draft, actor, source.content_hash],
  );
  return rows[0].path;
}

export async function readReviewFiles(db: PoolClient, id: string, version: number, draft: string, actor: string) {
  return (await db.query<Artifact>("select * from app.authorize_review_files($1,$2,$3,$4)", [id, version, draft, actor])).rows;
}

export async function readApplicationRow(db: PoolClient, user: string, id: string) {
  const { rows } = await db.query<{ payload: { workflow_state: string } & Record<string, unknown> }>(
    `select ${publicApplicationRow} as payload from app.application_rows r where r.user_id=$1 and r.id=$2`, [user, id],
  );
  if (!rows[0]) assertReviewResult("missing");
  return rows[0].payload;
}

export async function readApplicationDraft(db: PoolClient, user: string, id: string, draft: string) {
  const { rows } = await db.query<{ payload: unknown }>(`select jsonb_build_object(
      'id', d.id, 'revision', d.revision, 'selected_source_id', d.source_id, 'cv_version_id', d.cv_version_id,
      'recipient', d.recipient, 'subject', d.subject, 'body', d.body_text, 'cover_letter', d.cover_letter_text,
      'answers', d.portal_answers, 'evidence', d.claim_citations, 'created_at', d.created_at,
      'document_requirements', d.document_requirements, 'document_review_required', d.document_review_required,
      'document_selections', coalesce((select jsonb_agg(jsonb_build_object('document_id', s.document_id,
        'requirement_id', s.requirement_id, 'selected_by', s.selected_by, 'selection_reason', s.selection_reason)
        order by s.position) from app.draft_documents s where s.user_id=d.user_id and s.draft_id=d.id), '[]'::jsonb),
      'files', jsonb_build_array(jsonb_build_object('file_id', c.id, 'kind', 'cv', 'filename', c.original_filename,
        'media_type', c.media_type, 'size_bytes', c.byte_size, 'sha256', encode(c.sha256,'hex')))
        || case when d.letter_sha256 is null then '[]'::jsonb else jsonb_build_array(jsonb_build_object(
          'file_id', d.id, 'kind', 'cover_letter', 'filename', d.letter_filename, 'media_type', 'application/pdf',
          'size_bytes', d.letter_size, 'sha256', encode(d.letter_sha256,'hex'))) end
        || coalesce((select jsonb_agg(jsonb_build_object('file_id', f.id, 'kind', 'ojt_document',
          'filename', f.original_filename, 'media_type', f.media_type, 'size_bytes', f.byte_size,
          'sha256', encode(f.sha256,'hex')) order by s.position)
          from app.draft_documents s join app.documents f on f.user_id=s.user_id and f.id=s.document_id
          where s.user_id=d.user_id and s.draft_id=d.id), '[]'::jsonb)) as payload
    from app.drafts d join app.cv_versions c on c.user_id=d.user_id and c.id=d.cv_version_id
    where d.user_id=$1 and d.application_id=$2 and d.id=$3`, [user, id, draft]);
  return rows[0]?.payload ?? null;
}
