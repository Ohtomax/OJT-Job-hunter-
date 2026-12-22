# Data schema

Local PostgreSQL stores workspace-owned records and work state. The workspace UUID comes from a private singleton database row. Local Supabase Storage holds immutable CVs, generated letter PDFs and OJT documents in the private `candidate-files` bucket. The [local workspace migration](../supabase/migrations/20261210000100_local_workspace.sql) establishes the singleton and transaction scope. The [API specification](SPECIFICATION.md) defines client field validation and the [system flows](SYSTEM_FLOW.md) define lifecycle transitions.

## Relationship and identity

```mermaid
erDiagram
    LOCAL_WORKSPACE ||--|| PROFILES : owns
    STORAGE_AUTH_USERS ||--o{ STORAGE_GRANTS : serves
    PROFILES ||--o{ CV_VERSIONS : uploads
    PROFILES ||--o{ DOCUMENTS : uploads
    PROFILES ||--o{ RULES : defines
    PROFILES ||--o{ OPPORTUNITIES : discovers
    OPPORTUNITIES ||--|{ LISTING_SOURCES : contains
    OPPORTUNITIES ||--o| APPLICATIONS : qualifies
    RULES ||--o{ APPLICATIONS : qualifies
    CV_VERSIONS ||--o{ APPLICATIONS : grounds
    APPLICATIONS ||--o{ DRAFTS : revises
    DRAFTS ||--o{ DRAFT_DOCUMENTS : pins
    DOCUMENTS ||--o{ DRAFT_DOCUMENTS : references
    APPLICATIONS ||--o| DISPATCHES : sends
    DRAFTS ||--o| DISPATCHES : seals
    PROFILES ||--o{ GMAIL_CONNECTIONS : connects
    PROFILES ||--o{ OAUTH_ATTEMPTS : initiates
    GMAIL_CONNECTIONS ||--o{ DISPATCHES : authorizes
    DISPATCHES ||--o{ THREAD_MESSAGES : tracks
    THREAD_MESSAGES ||--o{ ACTION_ITEMS : yields
    PROFILES ||--o{ JOBS : owns
    PROFILES ||--o{ DISCOVERY_CURSORS : checkpoints
    PROFILES ||--o{ STORAGE_GRANTS : authorizes
    JOBS o|--o{ STORAGE_GRANTS : bounds
```

### Column conventions

- All application relations below reside in private schemas outside the Supabase Data API allowlist. Local Supabase manages the separate `auth.users` and `storage.objects` schemas. Storage workload identities live in `auth.users`. The private workspace row references the one local profile through `profiles.user_id`. The launcher checks that this is the only profile in a local installation.
- **Owned row** in a table header adds `id uuid` PK, `user_id uuid` FK to `profiles.user_id`, and `created_at timestamptz` default database time. It also adds unique `(user_id, id)`, the target of every workspace-scoped FK. Generate UUIDs server-side except for client retry IDs on CV and rule creation. For those two tables the PK is the pair `(user_id, id)` to keep retry identity tied to its owning workspace. **Mutable** adds `version bigint` default 1, positive, incremented per committed change, and `updated_at timestamptz` default database time, maintained on writes. These are actual columns.
- All listed columns are required unless marked `?` (nullable). All instants use `timestamptz`. Date-only source text stays separate from resolved instants. Enumerated text columns use database checks. Arrays are one-dimensional, have no null members, and default to empty unless specified. Object specifications for `jsonb` are closed, versioned by their producer and validated on write. Empty objects/arrays represent known empty collections. A null value represents missing or pending information.
- Unless a stronger key is specified, a reference to an owned row uses `(user_id, referenced_id)` against `(user_id, id)`, with both columns included in the FK. Scope deeper relationships to their parent using the additional composite keys below. The transaction's workspace UUID, object prefix and database ownership must agree before reading or writing a file.
- Indexes below supplement PK/unique indexes. Index referencing FK columns beginning with `user_id` when the listed indexes do not already cover the same prefix. Physical index names are left to migrations. Referenced application evidence uses restrictive deletes. For approved erasure, clear nullable selection pointers and stop work before deleting descendants and Storage objects, then erase or reset the local workspace under the confirmed maintenance procedure. Retain a retryable restricted erasure manifest until all services confirm completion.

## Candidate and rules

### `app.local_workspace` — singleton, server only

| Columns | Type and meaning |
| --- | --- |
| `singleton` | boolean PK, default `true` with a check requiring `true`. Allows one row per installation database. |
| `workspace_id` | uuid unique FK to `profiles.user_id`. Bootstrap supplies the selected profile UUID and preserves it across restarts. |

Bootstrap creates the singleton and its profile in one transaction. Repeat startup reuses both rows and never resets preferences. Runtime code can resolve the UUID through a bounded read. Maintenance alone provisions or replaces it. For an explicit import, seed the row with the selected profile UUID and preserve its references and file paths. Remove the candidate profile's `auth.users` FK in the local conversion while retaining the separate Auth FK for Storage workload grants.

### `profiles` — mutable

| Columns | Type and meaning |
| --- | --- |
| `user_id`, `created_at` | UUID PK referenced by the workspace singleton, and creation instant default now |
| `full_name` | text?, null before setup, otherwise 1–120 trimmed characters. A resolved applicant name is required where a source template uses it. |
| `time_zone` | text, validated IANA zone, default `Asia/Manila`. Used for presentation and future outbound quota windows. |
| `daily_email_cap` | smallint, 0–100, default 10. Zero suspends dispatch. |
| `active_cv_version_id` | uuid?, same-owner FK to `cv_versions`. Only a ready version may be activated. |
| `quota_window_start`, `quota_window_end`, `quota_zone` | timestamptz?, timestamptz?, text?. Internal, set together under the profile lock. End is strictly later than start. |
| `next_send_at` | timestamptz?, internal earliest account-wide allowed handoff after stagger. |

Keep public preference edits versioned. Internal quota updates must preserve optimistic concurrency semantics. A candidate switches CVs by atomically changing the pointer. Historical drafts retain their own reference.

### `cv_versions` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `original_filename`, `media_type` | text, sanitized basename and validated PDF or DOCX media type |
| `object_key`, `byte_size`, `sha256` | text unique, bigint in 1–10,485,760, bytea exactly 32 bytes |
| `request_digest` | bytea, 32 bytes over normalized creation metadata and file digest. Same ID and digest replay the accepted resource. A different digest conflicts. |
| `parse_state` | text, one of `uploaded`, `processing`, `ready`, `failed`, default `uploaded` |
| `extracted_text`, `structured_cv`, `parser_version` | text?, jsonb?, text?. Ready requires all three. Structured entries include stable evidence IDs, field kind, text and source page/paragraph or offset. Skills and project evidence must be individually addressable. |
| `failure_code` | text?, safe machine-readable reason for a failed parse |

Index `(user_id, created_at, id)`. Validate content, signature, archive expansion and scan before releasing artifacts for use. File bytes and successful extracted evidence are immutable for this version. A replacement upload receives a distinct ID.

### OJT documents and draft selections

`documents` stores candidate-owned immutable file identities and scan state. `draft_documents` binds an ordered selection to an immutable draft revision with same-owner references. The [persistence contract](OJT_DOCUMENTS_PROPOSAL.md#persistence-additions) defines schema constraints, worker capability, RLS, and dispatch manifest additions. Use private keys under `{user_id}/documents/{document_id}/` and apply the exact-object operations in the Storage section below.

### `rules` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `name`, `enabled` | text 1–100 characters, boolean default true. Only enabled rules participate in qualification. |
| `mode` | text, `approval_queue` or `auto_send`. Default `approval_queue`. |
| `target_titles` | text[], at least one title |
| `required_keywords`, `excluded_keywords`, `locations`, `work_modes` | text[] each. Work modes limited to `remote`, `hybrid`, `onsite`. Empty optional arrays impose no condition. |
| `min_match_score`, `daily_email_cap` | smallint 0–100 each. Threshold defaults to 70 and rule cap to 5. Zero cap prevents sending under this rule. |
| `request_digest` | bytea, 32 bytes over the original canonical create request, retained after edits for creation replay |

Limit each array to 50 distinct normalized values of 1–120 trimmed characters and reject overlapping required/excluded keywords. Index enabled rules on `(user_id, created_at, id)`. Disable a used rule to preserve dispatch evidence.

## Discovery, qualification and tailoring

### `opportunities` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `company_normalized`, `role_normalized` | text, nonempty deterministic keys. Normalization follows the [matching contract](SPECIFICATION.md). Immutable once an application occupies the key. |
| `company`, `title` | text, display values |
| `first_seen_at`, `last_seen_at` | timestamptz, last greater than or equal to first |
| `requires_distinct_vacancy_review` | boolean default false. Set when a stable board listing identity is observed under a different canonical company or role. The restriction applies even if another source is chosen for this opportunity. |

Unique `(user_id, company_normalized, role_normalized)`. The application FK targets a second unique key on `(user_id, id, company_normalized, role_normalized)`. Index `(user_id, last_seen_at, id)`. A nonmatch can retain provenance without an application. Duplicate listings from other platforms attach to the same opportunity.

### `listing_sources` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `opportunity_id` | uuid FK to `opportunities` |
| `platform`, `adapter_id`, `external_key` | text each. Platform is a registered board identifier such as `linkedin` or `jobstreet`. External key is provider listing ID or digest of canonical listing URL in a distinct key namespace. |
| `listing_url`, `company`, `title`, `description` | text? for the validated source HTTPS URL, text for each display field. A source without a safe URL needs a stable provider listing ID. |
| `location`, `work_mode` | text? each. Work mode uses the three rule values. Missing or ambiguous location/work mode stays null. |
| `application_method`, `recruiter_email`, `portal_url` | text? each. `direct_email` requires a validated posted address. `external_portal` requires an actionable HTTPS application or posting URL. With neither destination, store a null method and hold any qualifying application for review. |
| `subject_template`, `cover_letter_required`, `instructions` | text?, boolean?, jsonb. Preserve exact mandated subject string, source-labelled subject/recipient/letter instruction excerpts, required letter format, and employer questions with source references. Unknown letter requirements stay null until resolved. |
| `content_sha256`, `posted_at`, `expires_at`, `first_seen_at`, `last_seen_at` | bytea (32 bytes), timestamptz?, timestamptz?, timestamptz, timestamptz. Preserve unknown publication/expiry dates as null. |
| `availability` | text, `open`, `closed` or `unknown`. Explicit provider closure disables new sends from this source. |

Unique `(user_id, adapter_id, external_key, opportunity_id)` and `(user_id, opportunity_id, id)`. A partial unique index on `(user_id, adapter_id, external_key)` allows one current canonical source per stable board listing. The `is_current` boolean defaults to true. For a material identity change, preserve the historical source, clear its current flag, and insert or restore the source for the newly observed canonical identity. Preserve original application and dispatch links. Index `(user_id, platform, opportunity_id)`.

### `applications` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `opportunity_id`, `company_normalized`, `role_normalized` | uuid, text, text. Composite FK includes the user and all three columns and must match the canonical opportunity. |
| `rule_id`, `rule_version`, `cv_version_id`, `selected_source_id` | uuid FK to `rules`, bigint > 0, uuid FK to `cv_versions`, uuid FK to `listing_sources` within the same opportunity |
| `rule_snapshot`, `source_snapshot`, `match_evidence`, `score_version`, `match_score` | jsonb, jsonb, jsonb, text, smallint 0–100. Record winning rule fields, listing revision/hash and instructions, hard-rule outcomes, distinct requirement phrases, supporting source spans and matched CV evidence IDs, scoring version and resulting score. |
| `workflow` | text, `draft_pending`, `needs_review`, `queued`, `sending`, `delivery_unknown`, `sent`, `portal_ready`, `portal_submitted` or `closed` |
| `derived_status`, `status_override` | text default `prospect`, text?. Allowed tracker vocabulary is `prospect`, `applied`, `replied`, `interview_invite`, `assessment`, `rejected`, `withdrawn`. The effective status is the override when present, otherwise the derived value. |
| `status_message_id` | uuid?, FK to the same application's `thread_messages`. Points to the latest message supporting the derived reply outcome. Its provider instant and ID establish the comparison watermark. |
| `current_draft_id`, `approved_draft_id` | uuid? each, FKs to `drafts` within this application. The approval pointer identifies the reviewed revision. |
| `applied_at`, `last_reply_at`, `hold_reason` | timestamptz?, timestamptz?, text?. Applied instant comes only from provider acceptance or candidate-confirmed manual submission. Hold reason is a safe enum-like code. |

**Duplicate boundary.** Unique `(user_id, company_normalized, role_normalized)` and unique `(user_id, opportunity_id)`. A worker inserts or reads the winner under concurrency and enqueues tailoring only for a new row. A closed, withdrawn, rejected or uncertain application retains the same key. A key collision on two real vacancies at one company/title deliberately shares one application in this release.

Indexes support tracker access on `(user_id, workflow, created_at, id)`, `(user_id, effective status expression, id)`, `(user_id, match_score, id)`, `(user_id, applied_at, id)`, and `(user_id, created_at, id)`. Search company/title via the owner-scoped join to `opportunities`, with trigram indexes on normalized display search fields where substring search is required. The earliest open dated checklist item supplies `follow_up_due_at` at read time.

### `drafts` — owned row, immutable revisions

| Columns | Type and meaning |
| --- | --- |
| `application_id`, `revision`, `cv_version_id`, `source_id` | uuid FK to `applications`, positive integer, uuid FK to `cv_versions`, uuid FK to `listing_sources`. Creation checks the application opportunity and same pinned CV. |
| `source_snapshot`, `template_version`, `model_version` | jsonb with source revision/hash, instructions and recipient provenance, text for generation policy/template, text? for actual provider/model |
| `recipient`, `subject`, `body_text`, `cover_letter_text` | text? each. Direct email requires recipient, subject and body before eligibility. A required cover letter must be present. The portal packet carries copyable grounded text. |
| `portal_answers`, `claim_citations`, `review_flags` | jsonb array of question/answer/provenance, jsonb array of claim → CV evidence/posting requirement, text[] of unresolved issues |
| `letter_object_key`, `letter_filename`, `letter_sha256`, `letter_size` | text?, text?, bytea? (32 bytes), bigint? (> 0). All absent or all present. Represents final PDF bytes in Storage. |
| `created_by` | text, `worker` or `candidate` |

Unique `(user_id, application_id, revision)`, unique `(user_id, application_id, id)` for composite references. Enforce unique non-null letter keys. Allocate revision and switch application pointers under the application lock. Each edit creates a new immutable revision, clears any prior approval, and recomputes checks and required artifacts before sending. Source changes can select only an actual published source on the same opportunity.

## Mail, replies and action items

### `oauth_attempts` — owned row, server only

| Columns | Type and meaning |
| --- | --- |
| `state_digest`, `verifier_ciphertext` | bytea unique (32-byte digest of a cryptographically random OAuth state), bytea? (authenticated encrypted PKCE verifier, erased on consumption) |
| `browser_binding_digest`, `oidc_nonce_digest`, `expires_at`, `consumed_at` | bytea (32-byte digest of a server-issued browser binding), bytea (32-byte digest of the one-time OpenID Connect nonce), timestamptz, timestamptz?. Expiry follows creation. |

Index `(expires_at)` for cleanup. The callback locates one unexpired digest, verifies its originating browser binding and consumes the attempt exactly once under lock. The transaction returns its bound user and verifier only to the callback service. The return destination is the fixed local settings page. Never retain an authorization code. A failed exchange requires a new attempt.

### `gmail_connections` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `google_subject`, `mailbox_email`, `scopes` | text (private, immutable Google OpenID Connect `sub`, 1–255 characters), text (current Gmail profile address, canonicalized), text[]. Preserve actual granted scope names. |
| `state`, `connected_at`, `disconnected_at`, `last_sync_at` | text (`connected`, `reauth_required`, `disconnected`), timestamptz, timestamptz?, timestamptz?. Last sync identifies the last successful tracked-mail synchronization for that connection. |
| `token_ciphertext`, `wrapped_key`, `wrapping_key_ref`, `nonce`, `auth_tag`, `crypto_version` | bytea?, bytea?, text?, bytea?, bytea?, smallint?. Complete envelope while connected. AES-256-GCM authenticates ciphertext against connection and owner IDs with a fresh nonce per encryption. A wrapping key in the OS-protected local credential store protects the data key with matching context. Rotate atomically. A legacy envelope requires a fresh mailbox consent during local import. |

Unique `(user_id, google_subject)` and unique active connection per user. Enforce global uniqueness of the active Google subject and active canonical mailbox address, including during reauthorization. An active binding owned by another candidate fails opaquely. Only the same owner and verified subject can revive a historical binding. A returning subject can update the display address without reassigning thread identities. Atomically deactivate the prior binding when changing accounts. Disconnect locks the connection and erases its entire envelope in the transaction that disables local access. The revocation handler may retain one transient copy for an immediate upstream revocation attempt after commit. A crash or provider outage leaves the local disconnect effective. Historical receipts retain their mailbox binding. Limit status projection to mailbox, connection state, timestamps and granted capabilities. Access tokens remain transient. Gmail API IDs are opaque text scoped to their mailbox. [Gmail thread resource](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads)

### `dispatches` — owned row, mutable delivery metadata, immutable sealed payload

| Columns | Type and meaning |
| --- | --- |
| `application_id`, `draft_id`, `rule_id`, `gmail_connection_id` | uuid each, FKs to application, its exact draft revision, winning rule and authorized connection. Check the rule against the application at claim time. |
| `state` | text, `in_flight`, `nonaccepted`, `unknown` or `accepted`. Applies to the latest authorized handoff for this intent. |
| `rfc_message_id`, `sender`, `recipient`, `subject`, `body_text` | text each. Globally unique stable RFC Message-ID allocated before the first network call. Freeze envelope and exact subject/plain body being submitted. |
| `cover_letter_text`, `attachment_manifest`, `payload_sha256` | text?, jsonb array, bytea (32 bytes). Ordered manifest contains kind, owning CV version or draft ID, immutable object key, filename, media type, byte length and SHA-256 per attachment. Require the pinned CV and the pinned PDF when instructed. |
| `attempt_no`, `handoff_at`, `charge_window_start`, `charge_window_end`, `charge_zone`, `jitter_seconds` | positive integer, timestamptz each for handoff and both bounds, text, smallint 0–120. Persist before allowing the single designated worker to call Gmail. |
| `rejection_history`, `last_error_code` | jsonb array default empty of definitively rejected attempts with attempt number, instant, charge window and safe proof/reason code, text?. Redact provider bodies. |
| `gmail_message_id`, `gmail_thread_id`, `accepted_at`, `last_reconciled_at` | text?, text?, timestamptz?, timestamptz?. Accepted requires both IDs and accepted instant. |
| `sync_status`, `last_sync_at` | text (`pending`, `current`, `unavailable`, default `pending`), timestamptz?. Scope this freshness evidence to the dispatch's own thread. Advance sync time only after a complete successful read/merge. |

Unique `(user_id, application_id)`, unique `(user_id, application_id, id)`, unique `(user_id, gmail_connection_id, id)`. Unique non-null `(gmail_connection_id, gmail_message_id)`. Index `(gmail_connection_id, gmail_thread_id)`, `(user_id, charge_window_start, state, rule_id)`, and unresolved `(state, last_reconciled_at, id)`. Delivery metadata updates are guarded by prior state and attempt number. An accepted dispatch is irreversible. A Gmail thread may contain multiple application conversations. If an observed thread cannot be attributed uniquely, hold for review and never attach its contents to a different application by guesswork.

### `thread_messages` — owned row, immutable observed mail, mutable extraction state

| Columns | Type and meaning |
| --- | --- |
| `application_id`, `dispatch_id`, `gmail_connection_id` | uuid, tied by composite FKs to the same dispatch, application and mailbox |
| `gmail_message_id`, `gmail_thread_id`, `rfc_message_id` | text, text, text?. Require the observed thread to match its accepted dispatch. |
| `direction`, `sender`, `recipients`, `subject`, `body_text`, `provider_time` | text (`outbound` or `inbound`), text, text[], text, text?, timestamptz. `body_text` is null exactly when `body_state` is `unavailable`. A complete empty message has an empty string. Include the candidate’s later sent replies. |
| `attachments`, `body_state` | jsonb array of attachment filename, MIME type and byte size, text (`complete` or `unavailable`). Preserve explicit unavailable markers. Recruiter attachment bytes are outside the tracked thread record. |
| `parse_state`, `parser_version`, `classification`, `extraction`, `processed_at` | text (`pending`, `complete`, `needs_review`, `failed`, `skipped`), text?, text? (allowlisted reply outcome), jsonb? (evidence spans, confidence or ambiguity, extracted item keys), timestamptz? |

Unique `(gmail_connection_id, gmail_message_id)` and `(user_id, application_id, id)`. Index `(user_id, application_id, provider_time, gmail_message_id)`. Ignore duplicate provider IDs. Parse only relevant inbound human replies. Match the original sent message to the immutable dispatch. Strip scripts and remote resources while converting HTML to text. Show an unavailable marker when access to a tracked message is lost. No whole-mailbox body collection.

### `action_items` — owned row, mutable

| Columns | Type and meaning |
| --- | --- |
| `application_id`, `thread_message_id` | uuid each. FK to `applications` and composite FK to `thread_messages` scoped to this application. |
| `item_key`, `kind`, `label`, `evidence_quote` | text each. Stable key within the source message, category (`document` or `next_step`), candidate-readable task, exact grounded source excerpt. |
| `due_text`, `due_at`, `due_zone` | text?, timestamptz?, text?. Keep source wording. Reliable date-only requests resolve at the end of the named date in the candidate zone. Ambiguous deadlines keep only their text. |
| `done`, `completed_at` | boolean default false, timestamptz?. Set or clear together on version-checked candidate action. |

Unique `(user_id, thread_message_id, item_key)`. Partial index on `(user_id, application_id, due_at)` for open items with a due instant and another on `(user_id, due_at, application_id)` for the due filter. Extraction retries merge by key and preserve manually completed items. Candidate-facing action types and labels must be attributable to an inbound message.

## Durable background work

### `jobs` — owned row, mutable, server only

| Columns | Type and meaning |
| --- | --- |
| `kind`, `dedupe_key`, `payload` | text (registered worker kind), text, jsonb with typed identifiers and revision/watermark. Payload carries pointers and expected versions only. |
| `state`, `available_at`, `attempts`, `max_attempts` | text (`pending`, `running`, `succeeded`, `dead`), timestamptz, nonnegative integer default 0, positive integer. |
| `lease_token`, `lease_until` | uuid?, timestamptz?. Required together only when running. |
| `last_error_code`, `finished_at` | text?, timestamptz?. Store a sanitized reason on retry/dead-letter and terminal time on success/exhaustion. |

Unique `(user_id, kind, dedupe_key)`. Example logical keys are CV ID for parsing, rule/time bucket for scans, source hash plus rule and CV version for qualification, application/draft revision for rendering or dispatch, and mailbox/message ID for reply extraction. Repeated polling and reconciliation use successive scheduled time buckets. Index `(kind, available_at, id)` for pending work and `(lease_until, id)` for running work. Handlers resolve each referenced row against leased `user_id` and verify type, parent, and version before effect. Keep domain uniqueness after expiring finished jobs.

### `discovery_cursors` — owned row, mutable, server only

| Columns | Type and meaning |
| --- | --- |
| `rule_id`, `rule_version`, `adapter_id` | uuid FK to `rules`, positive bigint, text for the authorized connector |
| `query_digest`, `cursor_value`, `last_success_at`, `last_error_code` | bytea (32-byte digest of normalized query), text? (opaque page/watermark), timestamptz?, text? |

Unique `(user_id, rule_id, rule_version, adapter_id, query_digest)`. Checkpoint a fetched page only in the transaction that persists its sources and enqueues dependent work. An interrupted or invalidated cursor can restart from a bounded provider window and rely on source/application uniqueness. Gmail polls known accepted threads independently, deduplicating by provider message ID.

### `storage_grants` — owned row, server only

| Columns | Type and meaning |
| --- | --- |
| `service_auth_uid` | uuid FK to `auth.users.id`. Must identify the local installation's dedicated allowlisted Storage workload identity for this capability. The candidate owner's UUID is carried separately in `user_id`. |
| `bucket_id`, `object_key`, `operation` | text each. Bucket is `candidate-files`, object key must start with the exact owner UUID as its first path segment. Operation is `read`, `create` or `delete`. No wildcard or prefix grant. |
| `job_id`, `lease_token` | uuid? each, required together for job-originated operations. Same-owner FK to `jobs`. Capture the issuing lease token and recheck it for current validity. |
| `expires_at` | timestamptz, strictly after database issuance time, limited to the operation's short configured maximum and any worker lease expiry. |

Index `(service_auth_uid, bucket_id, object_key, operation, expires_at)` and `(expires_at)` for cleanup. Issue a grant only after validating the candidate's requested reference or the current worker's job, asset and lease. A Storage RLS helper with fixed search path and limited privileges returns only a boolean for the current service Auth identity, bucket, exact object, operation, owner prefix, unexpired grant, and still-current lease when applicable. Browser requests cannot provision a workload identity or directly call the issuing routine. A service may remove its completed grant early. Periodically purge expired grants.

## Discovery data

Automation settings, source and run records, job alert previews and lead records follow the [column conventions](#column-conventions) and [privilege model](#row-level-security-and-privileges). Workspace and module form the lead preferences key. These tables force RLS. The existing application identity, approved revisions, dispatch uniqueness and Gmail thread ownership remain in their original tables. See the roadmap for activation and verification status. [Task evidence](TASKS.md#automated-discovery-roadmap)

| Relation | Key and purpose | Required constraints and indexes |
| --- | --- | --- |
| `automation_settings` | One mutable row per workspace, keyed only by `user_id`. Persist `discovery_paused` (default false) and `browser_mode` (default `background`). | Accept only `background` or `visible`. Compare the settings version on edits. A restored installation retains its independent recovery hold. |
| `discovery_sources` | Unique `(user_id,adapter_id)` and `(user_id,module,id)`. Stable catalog mapping, `module`, platform, method, catalog revision, enabled flag default false, optional interval and next due time. | Match registered adapter syntax. Only board and site sources accept a cadence. Index enabled due sources by next due time and ID. A settings revision changes on configuration edits. Keep operational timestamps independent of that revision. |
| `discovery_runs` | One row per logical scan or delivered envelope. Source ID, source revision, run key, status, start, optional finish and delivery times, bounded counters, optional safe reason and next retry. | Unique `(user_id,source_id,run_key)`. Use a cycle and query digest for a scan, a nonreversible delivery fingerprint for an alert. Index `(user_id,source_id,started_at,id)`. Update progress under a lease. Freeze completed receipts. |
| `job_alert_previews` | Source ID, item key, employer, title, safe link, received time, incomplete reason and purge time. | Unique `(user_id,source_id,item_key)`. Permit only job alert sources. Index source and received time. Remove a preview when a complete item with that identity commits. No application FK. |
| `lead_preferences` | Unique `(user_id,module)`. Validated, versioned filter object with the [declared defaults and limits](CLIENT_HUNTER_PROPOSAL.md#preferences-and-ranking). | Only `freelancer` and `facebook`. Provision one row per module. Match decisions pin the preference version. |
| `leads` | One project or group request. Store module, title, limited excerpt, skills, optional budget, contact instruction, posted and expiry times, availability, first and last observation, match decision, evidence, state, optional draft and outcome metadata. | Unique `(user_id,module,id)`. Index by owner, module, state, priority, first match and ID. Add partial indexes for open reminders and scheduled purges. |
| `lead_origins` | Lead ID, source ID, module, platform-scoped stable key, canonical link, last content digest and observation time. | Unique `(user_id,source_id,external_key)`. Require same-owner and same-module FKs to both parents. Index by lead ID and by owner, module and external key. Remove with lead deletion. |

**Source identity.** Catalog IDs identify one employer board or notification channel. Use one source per employer, including region where needed. Keep the adapter ID stable across configuration revisions. For full jobs use existing `listing_sources.adapter_id`, `external_key`, `discovery_cursors` and application keys. Join the adapter ID to the source within its workspace. Keep legacy fixture and licensed records readable without a new catalog entry. Include catalog revision in the query digest for new sources so older cursors cannot resume changed queries.

**Run and receipt semantics.** Methods are `api`, `html`, `browser`, `alert`, `licensed` and `fixture`. Run states are `running`, `deferred`, `completed`, `partial`, `failed` or `cancelled`. Track deliveries separately from items. Every processed item contributes once to accepted, duplicate, incomplete or rejected. Record first matches separately. Update counters only when the matching page or receipt commits. Store no raw mail or URLs in run history. Derive health (`disabled`, `ready`, `running`, `deferred`, `blocked`, `error`) and coverage (`unverified`, `limited`, `verified`) from policy, readiness and latest evidence for the active revision. Verified means the scoped read or delivery was observed. A simulated run never proves live coverage.

**Run controls.** Record nullable `actual_browser_mode`, `cancel_requested_at` and an expiring focus request bound to the current lease on an active discovery run. An outstanding cancellation displays as stopping until the worker acknowledges cleanup or recovery confirms termination. Serialize a stop request and page commit on the same owned run row. Recheck cancellation and lease before applying results. Never persist a process handle, executable command, page snapshot or browser profile. Compute active workers from distinct live discovery claimants, excluding completed or expired leases.

**Lead identity and updates.** Use a unique `(user_id,module,identity_key)` on `leads`. Hash a platform-qualified project ID or group and post ID. Otherwise use a namespaced digest of the validated canonical link. Serialize on identity and reconcile previously known links before promoting a link key to an ID. If two keys point to different leads, flag a conflict and preserve both user histories. A repeat via another channel adds attribution. Similar text alone never merges identities. Reject cross-module or foreign origins using composite keys including `user_id` and `module`. The job pipeline and lead pipeline share no identity keys.

**Lead fields.** Store optional decimal bounds as exact nonnegative numbers, separate currency and billing basis, all nullable when unsupported. Never store a floating-point estimate. Preserve original evidence. Require `first_seen_at <= last_seen_at`. Record availability as `open`, `closed` or `unknown`. Keep the filter version, scoring version, content digest, decision (`review`, `matched` or `excluded`), priority 0–4, supporting phrases and flags. Set `first_matched_at` once when first eligible. A nullable draft stores text, origin, input digest and review flag. Store the [workflow state](CLIENT_HUNTER_PROPOSAL.md#tracking-and-privacy), optional `action_at` and `follow_up_at` separately. Only a user transition can set `action_at`. An unresolved, excluded, closed or expired request cannot generate an active recommendation. A stale worker cannot overwrite a newer decision or user edit.

**Leases and retention.** Reuse `discover` and `evaluate` for employer jobs. Extend allowed job kinds, worker grants and fenced routines together for `ingest_alert` and `evaluate_lead`. Deduplicate by source revision plus receipt fingerprint, or lead ID plus input digest and preference version. Store only pointers in jobs. A scoped job-alert ingestion can enqueue existing evaluation for eligible job rules. A lead job has no such permission. Keep browser assistance sessions ephemeral. Derive the dashboard from persisted events and current state without a separate notification outbox.

**Suppression.** For `do_not_contact`, erase content, drafts, contact details, reminders and origin links. Retain only ownership, version, minimal hashed identity, decision and expiry. Permit empty content fields for that state. Check suppression before upserting incoming data. A user deletion removes the suppression key as well.

**Retention.** The limits are 24 hours for pending handoff eligibility, seven days for incomplete previews, 30 days for terminal run history and at most 90 days since the last user activity or initial capture for leads and their origins. Shorter source terms apply first. Ingestion replays never extend retention. A user deletion removes associated lead content and source keys. The alert worker purges expired previews, leads and up to 500 expired runs per turn. Candidate applications and dispatch evidence have their own retention contract. Restored data must pass expiry checks before display or scheduling.

## Row-level security and privileges

Enable and force RLS on every application table named above. Schema owner/migrator is offline for normal operations. Runtime logins have no ownership, superuser or `BYPASSRLS` rights. Browsers and the Supabase `anon` and `authenticated` roles have no direct application-schema or mutation grants. Express resolves the singleton workspace UUID after local request admission and sets it transaction-locally inside a pooled database transaction. An unset or mismatched subject denies access. Never accept the subject as a request field. Provisioning alone inserts the singleton, and normal runtimes resolve it through a restricted read. Use read-only safe column projections and bounded mutation routines. Routine ownership and search paths must preserve RLS, with execute revoked from public. A worker obtains a job-specific, transaction-local subject via a scoped claim. Separate capabilities guard scanning, mail secrets, writing drafts, reconciling mail, and checklist extraction. [Supabase RLS guidance](https://supabase.com/docs/guides/database/postgres/row-level-security)

The table lists allowed operations. Every candidate read, insert, update or removal enforces same-owner checks on existing and new rows. Internal writers enforce the same workspace boundary plus the indicated state and lease checks. All unlisted operations are denied. Scheduler access is limited to purpose-bound routines for selecting due work, recording leases and scheduling the next unit. Scheduler results contain only the job authority and identifiers required for that task.

| Table | Express acting for verified candidate | Scoped internal capability |
| --- | --- | --- |
| `app.local_workspace` | Resolve current UUID through the restricted read. No browser route exposes the singleton row. | Resolve current UUID through the restricted read. Provisioning is a maintenance operation. |
| `profiles` | Read safe personal fields, update allowed preferences and activate ready owned CV | Read qualification settings. Lock/update quota and stagger only in dispatch. |
| `cv_versions` | Create owned version through upload, read its safe parse/file metadata and extracted preview | Parse worker reads original, writes extraction once and updates parse state. |
| `rules` | Create, read and edit own rule through validation | Read eligible rules, compare versions on qualify/send. |
| `opportunities` | Read own summary via tracker | Discovery inserts/merges normalized opportunity. |
| `listing_sources` | Read eligible published listing fields for own tracker/drawer | Discovery upserts provenance under stable keys. |
| `applications` | Read own tracker rows. Versioned routines edit permitted status/selection, close, approve or record portal submission. | Qualification creates. Tailoring, dispatch and reply workers advance only their allowed transitions. |
| `drafts` | Read versions in own application and request a revised version | Tailoring/editor service appends validated revision with immutable asset and advances pointer. |
| `oauth_attempts` | Initiate bound attempt only | Callback consumes exactly one bound attempt by state and browser binding, expiry worker purges. |
| `gmail_connections` | Read secret-free connection status via projection. Initiate or disconnect own binding. | OAuth/token capability writes envelopes or reads a bound envelope for authorized mail operations. Polling/extraction never returns tokens to clients. |
| `dispatches` | Read own safe audit projection including exact sent content and attachment identities | Dispatch claims and updates fenced attempt. Reconciliation may record only verified receipt or continued uncertainty. |
| `thread_messages` | Read sanitized text and safe metadata for own correlated application | Poller appends messages, parser updates extraction fields only for its claimed inbound row. |
| `action_items` | Read own checklist, change only completion through versioned action | Parser upserts grounded items while preserving manual completion. |
| `jobs` | No table reads or direct writes. A bounded domain mutation can enqueue its corresponding job. | Scheduler claims due work, worker renews and resolves only its lease, dead-letter operations are audited. |
| `discovery_cursors` | No access | Claimed discovery adapter reads/updates only its bound owner, rule, revision and adapter. |
| `automation_settings`, `discovery_sources`, `discovery_runs` | Safe settings, catalog and run projections. Edit visibility, pause, enablement and allowed cadence. Request focus or cancellation for an owned scan. | Catalog sync validates policy. Scheduler checks pause before reserving work. A claimed worker updates its own progress and acknowledges controls. |
| `job_alert_previews` | List current incomplete previews for an owned source | Scoped job alert intake upserts or removes incomplete entries. |
| `lead_preferences`, `leads`, `lead_origins` | Read summaries, detail and preferences. Versioned edits to preferences, state, draft and reminders. Select and save eligible analysis through scoped routines. Delete an owned lead. | Intake binds sources. Evaluation writes evidence and generated drafts. Both capabilities are isolated from CVs, mail and dispatch. |
| `storage_grants` | No table reads or direct writes. An authorized file routine may issue one grant for one owned object and operation. | A job-bound routine issues scoped grants. A restricted helper checks an exact grant on behalf of Storage. A maintenance routine expires grants. |

**Storage.** Keep `candidate-files` private. Originals use a server-generated immutable path beneath `{user_id}/cv/{cv_version_id}/`. Letters use `{user_id}/letters/{application_id}/{draft_id}/`. Use fixed safe basenames, MIME validation and no-overwrite creation. Each Storage workload uses its own ordinary service identity from local Supabase Auth. Storage RLS maps object SELECT to a read grant, INSERT to a create grant and DELETE to a delete grant, and denies UPDATE. If an operation also requires SELECT, authorize that exact read separately. Express checks the application's ownership and its CV/draft reference, then uses a read grant to sign only that object for at most five minutes. A signed link already issued remains usable until expiry. Keep unrestricted service credentials outside request/worker runtimes. A staged but unreferenced object can be deleted only after checking outstanding writes, a grace period and reference absence. Preserve a still-referenced CV or PDF during replacement/disconnect. [Supabase Storage access control](https://supabase.com/docs/guides/storage/security/access-control)

## Transaction and recovery contracts

1. **Deduplication and source pinning.** Resolve the canonical opportunity and stable listing in one transaction. Treat a uniqueness conflict as an existing resource, even for different connectors or rules. Pin a qualifying application to a source revision, CV version and rule snapshot. Pre-handoff source reselection records fresh evidence and requires fresh content validation and approval as applicable. Never free a dedupe key by changing tracker status.
2. **Authorization and race ordering.** Version-check all candidate edits and apply jobs with an expected application/draft version. Lock relevant rows in a common order for dispatch, approval, rule changes, disconnect and closing. One order is profile, rule, connection, application, dispatch. Recheck all eligibility after obtaining locks. Cap changes, disconnect, changed source instructions, stale approvals and cancellation must win or lose at a specific transaction boundary.
3. **Quota accounting.** Resolve a half-open civil-day window from the database clock and candidate quota zone, including 23/25-hour clock-change dates. Under the locked profile, count `in_flight`, `unknown` and `accepted` charges in that window for the user and then for the winning rule. Both counts must be strictly below their respective caps. A preflight failure consumes no charge. A zone edit leaves the current bounds intact. At the next rollover adopt the new zone. The first transition window ends at the first midnight in the new zone at or after a full quota day from the previous reset, preventing a shortened reset. Persist new bounds before admitting work. Do not advance early on cap or preference edits.
4. **Irreversible handoff.** With quota, minimum stagger, current candidate/rule/CV/source, connection, approved revision where applicable and attachment bytes verified, seal the dispatch and its charge, set `workflow=sending`, and persist `next_send_at` at handoff plus five minutes plus its sampled 0–120 second jitter. Commit before calling Gmail, release locks, and allow only the originating claimant one network submission. Disable implicit HTTP/SDK send retries. Only definite provider non-acceptance of that request permits reuse of the same sealed intent. Append rejection evidence, release the charge, recheck limits and place a fresh charge for the retry window. Rejection preserves minimum stagger. If the exact sealed draft is no longer eligible and a material change is required, set `needs_review` with `sealed_payload_changed` and block future Gmail handoffs for this application. The candidate may close it or select a documented external portal only when all attempts have definitive rejection evidence. An uncertain application remains fenced. [System flows](SYSTEM_FLOW.md)
5. **Lost provider outcome.** An expired sending lease, timeout after an attempted send, ambiguous provider failure, or crash before receipt persistence leaves the charge and the unique intent intact. Move to `delivery_unknown`. Search the original authenticated mailbox for the stable RFC Message-ID and verify sender, recipient, and payload evidence before accepting a single result. No result or multiple/conflicting results leave the intent blocked. Never infer non-acceptance from absence. Store the returned Gmail IDs, original accepted time, workflow, applied status and first thread-sync job in one transaction. A transaction replay converges on the same receipt.
6. **Reply ingestion.** Insert observed message and extraction job atomically. Record validated classifications, evidence, checklist upserts and the monotonic message watermark together. Replaying an older message cannot undo a newer classification, a manual status override, or human checklist completion. Resolve chronology by `provider_time` then opaque message ID for a stable tie-break. Retry parser/network failure independently of mail sending. Archiving an application or unlinking Gmail preserves its existing tracker audit subject to the retention and erasure contract.

### Local project page scans

Allow only the two reviewed page shapes alongside existing alert and fixture sources. Keep group registrations local to their workspace. Store schedule and revision in discovery_sources, execution in discovery_runs, and a scoped ingest_alert lease referencing the source and scan. No raw page bodies in jobs. Reuse lead receipt identity, retention and preference versioning. Source, job and run ownership must agree before a read and before commit.

### Lead analysis

`app.leads.ai_review` is a nullable JSON object limited to 16 KiB. It contains findings, a quote, ranked fit, overlapping skills, a draft suggestion, the approved skills digest and analysis time. Only the scoped `app.save_lead_analysis` routine saves a result for a still-current version returned by `app.lead_for_analysis`. Clear it on content or reply-channel changes, closure, loss of match, review flags, dismissal or suppression. Deletion and expiry follow the lead. Never store the ChatGPT session or a copy of the outbound request here. Omit the digest from API results.

### AI Job Hunter

Keep brief interpretation, selected excerpts, counters, search links and timers bounded in the local API session. Persist only validated fit evidence against its application and an owner-scoped guard for the selected rule revision. The guard directs new automatic email candidates through review even when the AI service is offline. A changed rule revision requires a new selection. Store no session material or raw provider replies. Use the existing application, source, draft, profile and rule versions, transaction-scoped candidate identity and row-level security. No synthetic or unverifiable listing can start a live application. Search results alone never create applications, draft files or dispatch jobs.

`app.job_ai_guards` has one row per owner and rule. An insert trigger pins the matching run identifier on `app.applications.job_ai_run`. This identifier carries no delivery authority. `app.job_ai_findings` binds a validated assessment to the application and exact draft. Save the finding and any eligible dispatch job in the draft transaction. Hide the assessment if an edit supersedes that revision. Both new tables enforce owner-scoped row-level security.

### Fixed job searches

Use discovery_sources for each board search and one registered discovery run per fixed query per due cycle. An enabled rule anchors the lease. Local qualification still checks every enabled rule. Hold a blocked source revision until a new enablement. Reuse listing_sources for canonical numeric posting identities, published evidence, observation times and portal links. No raw HTML or session data is persisted.

### Automatic job email consent

A job_auto_intents row binds an automatically queued draft to its run, application, source revision, consent deadline, connected mailbox ID, daily cap and local API session. The dispatch transaction checks this binding while holding the existing quota locks. The existing dispatch ledger counts accepted, in-flight and uncertain handoffs together.

### Phase 1 board discovery

The [Phase 2 extension](PHASE_2_JOB_ASSISTANT.md) permits the optional boolean `letter_prepared` in the owner-scoped assessment JSON. An absent flag is false. The existing digest binds source content, board revision, CV, policy and rule. Render supported text from the matched evidence at read time. No new tables, permissions, application drafts, additional CV copies or delivery intents.

Only `linkedin_web_ph`, `jobstreet_web_ph`, `linkedin_mail_ph` and `jobstreet_mail_ph` enter this path. Each current observation keeps its adapter, external key, canonical numeric URL and employer/title opportunity. `listing_sources.board_revision` records the source version seen at intake. Nullable `employment_type`, `salary` and `experience` come from explicit public facts. Only a new open browser observation establishes `last_verified_at`. Historical rows retain unknown verification. A closed observation invalidates the recommendation immediately.

`app.discovery_job_matches` has one stable UUID per owner and canonical URL. The unique URL combines the platform and numeric posting ID. Different IDs remain separate even under one opportunity. A sparse notification remains in `job_alert_previews` for up to seven days. When details arrive, keep its attribution, first observation and duplicate count and show the richer result once. Concurrent merges serialize on the owner and URL. A weaker alert cannot reopen or replace an observed browser posting. A repeated observation updates last seen and duplicate counts. An already processed delivery does neither.

The worker uses the existing evaluate lease. Any opportunity with a board observation bypasses automatic application creation, even when it also has an email destination. A restrictive insert policy independently fences the legacy qualification routine. Existing pinned application records remain untouched. Other opportunities retain existing qualification behavior.

The discovery policy requires explicit part-time, remote and Philippine eligibility, a matching enabled rule, an active CV, explicit required skills and at least the higher of 70% and the saved threshold. Missing evidence stays incomplete. An authenticated alert can be provisional. A qualified decision writes a single notice in the same transaction. Re-evaluation preserves the notice and read time. Only the owner can acknowledge a notice. The worker saves evidence references and a SHA-256 digest over material content, source authority, CV, selected rule revision and policy. The enabled-rule revision fingerprint invalidates selection after other rule edits. Timestamp-only updates preserve the assessment digest.

`app.discovery_job_decisions` runs with caller permissions and rechecks current ownership, rule set, CV, source revision and authorization, closure, deadline and a 24-hour freshness window on every read. Use `eligible` for ranking, notification and analysis, and the effective status and reason for display. The periodic local CV recheck also picks up pending decisions and changed rule sets or policy. Matches follow listing deletion, assessments follow match deletion, and erasing the local workspace removes both. No restore or reconnection creates submission authority.

The local API retains one `discovery_job_assessments` result per owner and match. A material digest binds it to a current eligible decision. A selection hash prevents re-analysis with identical evidence. The model selects only indexed evidence pairs and concerns. The API constructs display text from those inputs. A separate `discovery_web_leads` record per workspace and canonical employer URL records the first and latest citation. Show the latest 30 links within 30 days. Expired rows are removed on subsequent successful web intake. Both tables enforce owner and current workspace policies. Session plans, counters, time limits and consent are memory-only.

### Overnight Agent

`overnight_runs` stores the workspace, time window, cadence, source IDs and revisions, pinned rule and CV, preferences version, consent selection digest, state, generation and AI attempt counts. A partial unique index allows one unfinished run per workspace. `overnight_cycles` owns the lease, missed intervals, bounded role choices, item counters and safe failure reason. `overnight_items` references either an existing discovery match or an existing freelance lead through an owner-scoped foreign key. Uniqueness within a run prevents duplicate results across rechecks. Result counters and references commit together. Source disconnection, stale evidence and expiry affect what can be displayed or prepared. These tables force row-level security and contain no raw résumé selections, raw provider responses or submission payloads. The API prunes finished histories older than 30 days when a new run starts.

### Direct board provider cooldown

`discovery_sources.provider_cooldown_until` and `provider_throttle_streak` retain the HTTP 429 delay for registered direct PH board sources across run history, source edits, and worker restarts. Only the leased discovery runtime can set these values from current 429 diagnostics. A clean direct scan clears prior throttling. A rate-limited terminal run retains its stage, HTTP status, accepted and duplicate counts and `next_retry_at` as the earliest future check. Source revision and hard permission suspensions remain independent guards.

## Study materials

Migration 20261222000100 adds app.study_lessons (owner, lesson, immutable settings and validated JSON material) and app.study_attempts (owner, lesson, attempt, optional source attempt, question indices, answers and correct count). Composite keys keep practice within one lesson. Both tables force RLS matching the candidate subject and current workspace. The API can select and insert only. Rows remain local for the workspace lifetime and cascade on owner deletion.
