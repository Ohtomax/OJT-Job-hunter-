# OJT document storage and reviewed attachments

**Status: proposed; awaiting project-owner approval before implementation.** Task DOC-01 records this design only. This document does not change the approved implementation contracts until approved and reconciled into them.

## Confirmed requirement

The candidate uploads OJT documents into private storage. The AI identifies documents needed for an application and proposes suitable uploaded files as attachments. The candidate reviews the proposed files, replaces unsuitable ones, and approves the final application. Sending uses exactly the approved document versions.

This extends the existing [architecture](ARCHITECTURE.md), [API specification](SPECIFICATION.md), [data schema](DATA_SCHEMA.md), [system flow](SYSTEM_FLOW.md), [task plan](TASKS.md), and [workspace guide](../README.md). Keep React, Express, PostgreSQL, Supabase Auth, private Supabase Storage, and the existing Gmail dispatch mechanism.

## Candidate workflow

1. Open **OJT Documents** and upload a PDF or DOCX. Choose its form category, whether it is a template or a submission document, and optionally the application it belongs to. Show upload and safety-check progress.
2. Keep all ten form categories available in the library. A stored template is available for download. A submission document becomes eligible for attachment after its safety checks pass. The candidate determines whether its contents are complete and suitable.
3. During application drafting, identify document requirements from the selected posting's instructions. Suggest matching, eligible library files and show the instruction supporting each suggestion. A missing or ambiguous match remains visible for review.
4. Open Approval to see the recipient, message, CV, required cover letter, and every proposed OJT attachment. Show each file's name, category, size, upload date, download action, and selection reason.
5. Download and inspect any file. To change its contents, edit it locally and upload a replacement. Select the replacement in the application and save the draft. Selecting another existing eligible file or removing an optional attachment also saves a new revision.
6. Resolve all required documents and approve the displayed revision. Approval queues that revision under the existing quota and dispatch rules. The sent audit view preserves the exact attachment versions.

### Library categories

| Category | Form shown in the supplied reference |
| --- | --- |
| `application_form` | Form 1 Application Form |
| `letter_of_intent` | Form 2 Letter of Intent |
| `endorsement_letter` | Form 3 Endorsement Letter |
| `ojt_acceptance` | Form 4 OJT Acceptance Form |
| `training_agreement` | Form 5 Practicum Training Agreement |
| `work_extension_waiver` | Form 6 Work Extension Waiver |
| `dtr` | Form 7 DTR (Shared GSheet) |
| `weekly_journal` | Form 8 Weekly Journal |
| `evaluation_form` | Form 9 Evaluation Form |
| `ojt_log_sheet` | Form 10 OJT Log Sheet |

Form 7 in the reference is a DOCX file. Store its uploaded bytes like the other forms. A live Google Sheets connector remains outside the existing release scope.

## Selection and approval rules

- The AI proposes requirement categories and matching document IDs from a bounded catalog supplied for this candidate and application. Server validation checks the IDs, ownership, category, safety state, submission purpose, and application restriction. It checks requirement quotes against the selected posting. Unknown IDs or invented quotes cannot become attachments.
- Supply the model with requirement excerpts and eligible document metadata, rather than document bytes, signed links, mailbox credentials, or unrestricted Storage access. Treat filenames and posting excerpts as untrusted input. Document contents do not become CV evidence for claims in the letter.
- Automatically select a document only when a supported requirement has one eligible match. Multiple matches or unavailable required files produce review flags. A requirement that cannot be categorized remains unresolved until the candidate explicitly maps a suitable submission document to it.
- Every application with an OJT requirement or selected OJT document requires explicit candidate approval, including applications under an Auto-Send rule. Removing a suggested file cannot erase its source-backed requirement or bypass review. Persist the review requirement on the draft.
- The candidate may add an eligible OJT document manually, replace a suggestion, or remove an optional attachment. Required document omissions block approval. A template, checking/failed upload, foreign file, or file restricted to another application is ineligible.
- Approval binds the current application version, draft ID, recipient, message, and ordered attachment manifest. Each attachment selection change creates an immutable draft revision, increments the application version, and clears prior approval. Stale saves and stale approvals return a version conflict.
- Uploading a new library file never replaces a file already pinned in a draft or sent snapshot. File bytes and metadata for a successful upload remain immutable. Replacement means a new document ID and an explicit draft edit.
- Before approval and again before irreversible handoff, verify every attachment's availability, length, and SHA-256 digest. A missing or changed artifact blocks sending. The worker cannot substitute a newer file or regenerate a selection after approval.
- Preserve the existing delivery boundary: a sent or uncertain application cannot be sent again with replacement files. This proposal covers the initial application packet; a subsequent recruiter-requested document email needs its own approved follow-up contract.

## File and storage boundaries

Accept PDF and DOCX with the existing 10 MiB per-file limit, filename rules, multipart bounds, type/signature checks, archive-expansion limits, malware scanning, and isolated document inspection. Mark an upload ready only after checks succeed. Inspection runs without macros or external resource retrieval. A scan result confirms technical safety checks, not that a form is complete, signed, or appropriate for an employer.

Reuse the private `candidate-files` bucket with server-generated immutable keys under `{user_id}/documents/{document_id}/`. Issue operation-specific, expiring `storage_grants` for the exact object, using the existing API and worker identities. Extend only the bounded grant routines and workload capabilities needed for documents. Browsers obtain owner-checked API responses and short-lived download links.

Proposed application limits are ten supplementary OJT attachments and 15 MiB of total decoded attachment bytes, including the existing pinned CV and any required cover-letter PDF. Check both limits during draft save, approval, and dispatch before consuming a quota slot or calling Gmail. Also cap the complete MIME message at 22 MiB and its serialized Gmail API request body at 30 MiB. These are application limits; share their definitions across validation and transport. Oversize packets return a field error so the candidate can replace or remove eligible files.

A failed upload or scan leaves existing library files and the active CV usable. Persist upload reservations and safety-check jobs durably. Reuse orphan recovery with document reference checks, outstanding-write checks, and a grace period. Referenced originals remain available for historical downloads. Candidate erasure must cover document rows, jobs, and objects under the existing verified erasure procedure.

## Proposed persistence additions

Use the ownership, RLS, transaction-local identity, timestamp, and composite-FK conventions in [DATA_SCHEMA.md](DATA_SCHEMA.md). These are design additions, not executed migrations.

### `documents`

Each row represents one immutable uploaded file. Use primary key `(user_id, id)` to permit candidate-scoped retry IDs; metadata and file digest are included in the creation digest. Include `created_at` and internal scan-state timestamps.

| Fields | Contract |
| --- | --- |
| `user_id`, `id` | Candidate profile FK and client-generated upload UUID; unique together. |
| `category` | One category from the table above. |
| `purpose` | `template` or `submission`, chosen on upload. |
| `application_id` | Nullable same-owner FK; null permits reuse, otherwise selection is restricted to this application. |
| `original_filename`, `media_type`, `byte_size` | Sanitized filename and validated PDF/DOCX metadata; byte size is positive and at most 10 MiB. |
| `object_key`, `sha256`, `request_digest` | Immutable owner-prefixed key and 32-byte content/creation digests. Unique non-null object key. |
| `status`, `failure_code` | `uploaded`, `checking`, `ready`, or `failed`; safe failure code when failed. Only a current scan job may advance the state. |

Index `(user_id, created_at, id)` for the library and `(user_id, category, purpose, status, application_id)` for eligible selection. Candidate API capabilities create and read owned uploads. A lease-bound document-check capability reads only its claimed original and updates only its scan state. Tailoring and dispatch capabilities receive the minimum eligible-reference/file access they require. All other direct writes are denied.

Add the job kind `check_document`, payload `{document_id}`, and the dedicated `ojt_document_check` runtime capability using the existing job/lease infrastructure. Deduplicate by document ID within the candidate. The permitted scan transition is `uploaded` to `checking` to `ready` or `failed`; recovery may reclaim a `checking` document only through a current replacement lease. A failed document is replaced by a new upload. Use existing safe failure reasons where applicable, such as `encrypted_file`, `unsafe_document`, or an inspection failure, without returning scanner output.

### `drafts` additions

Add immutable `document_review_required boolean` and `document_requirements jsonb`. Each requirement has a draft-local `id`, nullable `category`, candidate-readable `label`, and exact `source_quote` from the pinned posting. The review-required flag is true whenever requirements or OJT attachments exist and is preserved after candidate edits for the same source. A source change recomputes requirements and eligibility and still requires review.

### `draft_documents`

| Fields | Contract |
| --- | --- |
| `user_id`, `application_id`, `draft_id`, `document_id` | Same-owner FKs to the application's immutable draft and document; primary key `(user_id, draft_id, document_id)`. This join uses its composite key instead of a separate row UUID. |
| `position` | Nonnegative ordering; unique within the draft. |
| `requirement_id` | Nullable ID in this draft's requirements; null denotes an optional candidate-added attachment. |
| `selected_by`, `selection_reason` | `ai` or `candidate` and a bounded, plain-text explanation. |

Create a new attachment set together with every new draft revision. Validate requirement membership, matching known categories, ready state, submission purpose, application restriction, duplicate IDs, and packet limits in the same version-checked mutation. At most one document fills one requirement in this first version; enforce unique `(user_id, draft_id, requirement_id)` for non-null requirements. Recheck mutable scan state and the current draft before approval/handoff. Restrictive references preserve document bytes needed by draft and dispatch evidence.

Extend the existing `FileRef`/dispatch attachment-manifest kind with `ojt_document`; its file ID is the document ID. Preserve the immutable object key, filename, MIME type, byte length, and digest in the sealed manifest. Update manifest validation, MIME assembly, reconciliation digest checks, drawer projections, file membership checks, and orphan recovery to handle this kind. Keep the existing CV and cover-letter identities and requirements.

## Proposed HTTP contracts

All routes are relative to `/api/v1`, require a confirmed candidate, use existing request admission and error envelopes, and return 404 for foreign references. Apply the existing upload-creation rolling limit across CV and document uploads together.

`Document` exposes `id`, `category`, `purpose`, nullable `application_id`, `filename`, `media_type`, `size_bytes`, `sha256`, `status`, nullable `failure_code`, and `created_at`. Storage keys, grants, and worker authority remain internal. `DocumentRequirement` exposes `id`, nullable `category`, `label`, and `source_quote`.

| Route | Request | Result and errors |
| --- | --- | --- |
| `POST /documents` | Multipart: `document_id`, `category`, `purpose`, optional `application_id`, and one `file`. | `202 Document` after the stored original and check job are recoverable; `200` matching replay; `409 id_conflict` for changed input with the same candidate/ID; `413` oversized file; `415` invalid PDF/DOCX; `422` invalid metadata; `503` incomplete persistence. |
| `GET /documents` | Optional `category`, `purpose`, `application_id`, `status`, `cursor`, and `limit` (default 50, range 1–100). | `200 {items:Document[],next_cursor:string\|null}`. Apply supplied filters together. `application_id` includes reusable documents and files restricted to that application. Stable `created_at desc, id desc` order; owner/filter-bound cursor. `400` invalid cursor; `422` invalid filters. |
| `GET /documents/:id` | Document UUID. | `200 Document` for upload/check polling; `404` absent or foreign. |
| `GET /documents/:id/file` | Document UUID. | `200 {url,expires_at}` for an owned ready document, including a template, after verifying bytes; URL lifetime at most five minutes. `409 document_not_ready` during checking/failure; `503 artifact_unavailable` if a ready file cannot be verified/read. |
| `PATCH /applications/:id/draft` | Extend the existing request with optional `documents:[{document_id,requirement_id:string\|null}]`, at most ten entries. This is the complete supplementary attachment selection when present; omission retains the current set. | Existing `{application,draft}` response. Permit saving an incomplete review, with unresolved-document flags. `409 version_conflict` for stale edits; `422 invalid_document_selection` for an ineligible selection or packet limit. The server derives selection provenance and reasons; the client cannot write them. |
| `POST /applications/:id/approve` | Existing `{expected_version,draft_id,confirm_distinct_vacancy?}`. | Existing queue response. Add `422 required_documents_missing` for unresolved requirements and `422 invalid_document_selection` for invalid files/limits; use existing version-conflict and artifact-unavailable handling. |
| `GET /applications/:id` | Existing drawer request. | Extend `Draft` with `document_requirements:DocumentRequirement[]`, `document_review_required:boolean`, and `document_selections:[{document_id,requirement_id,selected_by,selection_reason}]`. Include OJT `FileRef`s in draft/sent files. |
| `GET /applications/:id/files/:file_id` | Existing application and file IDs, extended to referenced OJT documents. | Existing signed-link contract; require membership in an accessible draft or sent snapshot of this application. A library file with no such membership receives 404. |

Keep all existing subject, answer, cover-letter, source-selection, quota, and no-duplicate-send rules. An attachment-only edit must satisfy the existing requirement that a draft patch changes at least one editable field.

## Flow and transaction boundaries

```mermaid
flowchart TD
    Upload["Candidate uploads OJT document"] --> Check["Private original and durable safety-check job"]
    Check --> Ready{"Checks pass?"}
    Ready -->|No| Failed["Show safe failure and allow another upload"]
    Ready -->|Yes| Library["Ready template or submission document"]
    Posting["Pinned posting instructions"] --> Suggest["AI suggests required categories and eligible documents"]
    Library --> Suggest
    Suggest --> Review["Show requirements and exact proposed files in Approval"]
    Review --> Change{"Candidate replaces a file?"}
    Change -->|Yes| Save["Upload or choose replacement and save new revision"]
    Save --> Review
    Change -->|No| Valid{"All required documents and bytes valid?"}
    Valid -->|No| Review
    Valid -->|Yes| Approve["Candidate approves current revision"]
    Approve --> Queue["Queue the approved revision"]
    Queue --> Verify["Recheck approval, files, quotas and dispatch eligibility"]
    Verify --> Seal["Seal exact manifest at existing handoff boundary"]
    Seal --> Gmail["Send and preserve existing receipt or uncertainty handling"]
```

Upload completion follows the existing reservation, object-write, durable-job, and orphan-recovery pattern. Each safety check is bound to the current worker lease. Draft creation/edit saves text, requirements, selections, the new revision, application pointers, cleared approval, and applicable work atomically. Approval checks external bytes outside long-held database locks, then revalidates ownership, state, version, and selected identities transactionally before queueing.

Dispatch reads the approved revision, verifies its ordered file manifest, and rechecks its approval under the existing handoff locks. A stale job exits. Preserve the current quota, stagger, connection, stable Message-ID, single-attempt, and uncertainty-reconciliation contracts. A reconnected mailbox or newer library upload cannot change a sealed payload.

## Mandatory acceptance cases

| Case | Required evidence |
| --- | --- |
| Library | All ten categories accept valid PDF/DOCX fixtures; progress reaches ready; failed checks show safe errors; templates download but cannot be selected for sending. |
| Ownership | Candidate B cannot enumerate, poll, download, select, approve, or obtain a Storage grant for candidate A's document. Unset transaction identity and direct bucket access are denied. |
| Grounded selection | Only eligible same-owner IDs from the supplied catalog can be suggested. Fake IDs/quotes are rejected. One eligible match is proposed; multiple matches and missing/unknown requirements remain reviewable. |
| Application restriction | A reusable document may be selected; a document restricted to another application is rejected in the API and database. |
| Required review | Auto-Send cannot bypass review for an OJT requirement, missing document, or selected OJT attachment. Removing the last suggestion still leaves source-backed requirements and review mandatory. |
| Candidate replacement | Replace an AI-proposed file with another eligible upload; saving produces a new draft/version and clears approval. Old tabs cannot approve the prior version. |
| Exact delivery | Approve files A and B; upload a newer file C; fixture dispatch still attaches A and B with their approved names, MIME types, lengths, and hashes. The audit download returns those same bytes. |
| Readiness and integrity | Incomplete, template, failed, foreign, missing, or digest-mismatched files cannot be approved/sent. Required omissions block approval. Failures never silently substitute a document. |
| Bounds and replay | Verify oversized/unsupported/archive-abuse uploads, shared admission limits, duplicate document IDs, identical/changed upload replays, ten-file and 15 MiB packet boundaries, and bounded encoded MIME construction. |
| Race and recovery | Concurrent replacement/approval has one version winner; stale scan/dispatch leases cannot commit; interrupted upload cleanup preserves referenced files; unknown Gmail outcomes retain the sealed packet. |
| Regression | Existing CV-only/cover-letter applications, portal copy/manual submission, immutable sent history, caps/stagger, and no-resend behavior continue to pass. |

Use synthetic files, mocked providers, isolated fixture databases, and existing browser fixtures for automated evidence. Live mailbox and hosted Storage checks require a separately designated test setup. Actual secrets, cloud configuration, deployment, and production database changes remain manual under the project rules.

## Sequential implementation tasks after approval

Each task follows review, implementation, relevant validation, diff review, mandatory verification, one commit, and one push before the next task. Do not mark feature tasks complete from this proposal.

| ID | Task | Definition of done |
| --- | --- | --- |
| DOC-01 | Specify OJT storage and reviewed attachments | Reviewable proposal contains requirements, contracts, schema, flow, acceptance cases, and the approval boundary; documentation checks pass and its single commit is pushed. |
| DOC-02 | Reconcile approved contracts | After owner approval, update the relevant sections of the six existing project documents consistently, record these tasks in TASKS.md, and preserve all unrelated approved behavior. |
| DOC-03 | Add document persistence and isolation | Author additive reviewed migrations for documents, draft requirements/selections, role grants, exact Storage grants, and bounded routines. Isolated migration tests prove ownership, references, retry, lease, and revision invariants. Migration execution in production remains manual. |
| DOC-04 | Implement library upload and safety checks | Ship upload/list/detail/download APIs and lease-bound scan/recovery support with existing admission, file validation, storage identities, and orphan guarantees. Synthetic safety, replay, and recovery cases pass. |
| DOC-05 | Suggest and revise application attachments | Ground requirements and suggestions in pinned posting evidence and eligible library metadata; extend draft edits, read models, manifest validation, and mandatory-review routing. Test missing/ambiguous requirements, manual replacement, and stale revisions. |
| DOC-06 | Enforce exact approved delivery | Extend approval checks, dispatch admission, MIME assembly, audit file access, and reconciliation to OJT manifests. Prove byte pinning, packet limits, no Auto-Send bypass, and unchanged uncertain-send handling. |
| DOC-07 | Integrate the document library and review UI | Build OJT Documents and attachment selection/replacement in Approval using the completed APIs. Accessible browser fixtures verify upload/check feedback, downloads, missing-document guidance, replacement, conflicts, and approval. |
| DOC-08 | Complete feature acceptance | Run the relevant isolated database, API, worker, client, and regression checks; record evidence and any manual integration checks still outstanding. Request explicit approval before starting another phase. |

Implementation starts only after the project owner approves this proposed extension. Approval of this design authorizes the sequential feature tasks, subject to the existing manual secrets/deployment restrictions and each task's verification gate.
