# System flows

This specification follows one candidate from local startup through discovery, application, and reply. The [API specification](SPECIFICATION.md) defines request and response contracts. The [data schema](DATA_SCHEMA.md) defines the keys and constraints that make these flows safe under retries.

## 1. Open the local workspace and optionally connect Gmail

```mermaid
sequenceDiagram
    actor C as Candidate
    participant R as Local React app
    participant E as Loopback Express
    participant D as Local PostgreSQL
    participant G as Google
    E->>D: Bootstrap or reuse the workspace and profile
    C->>R: Open http://127.0.0.1:3000
    R->>E: Request profile from the same origin
    E->>E: Check local request boundary
    E->>D: Read profile with transaction-local workspace UUID
    D-->>E: Workspace profile
    E-->>R: Open workspace
    opt Candidate chooses Connect Gmail
        R->>E: Begin Google consent
        E->>D: Bind expiring single-use attempt to workspace and browser
        E-->>R: Google authorization URL
        R->>G: Open consent screen
        G->>E: Return code and state to the loopback callback
        E->>D: Validate and consume bound state
        E->>G: Exchange code and verify scopes, ID token and Gmail profile
        E->>D: Save mailbox binding and locally encrypted refresh token
        E-->>R: Redirect to connection status
    end
```

A fresh browser opens the workspace without a sign-in screen. Express resolves the same installation UUID on each admitted request, including after a restart. Request data cannot change the workspace. Google consent authorizes the mail worker only. A denied consent or callback replay cannot activate a connection. The API binds the connection to the verified Google `sub` and displays the Gmail profile address. The candidate can continue reviewing drafts, organizing documents and using the tracker while disconnected.

Revoking the connection prevents new dispatches and polling. An in-flight Gmail request might already have crossed the network boundary. Preserve its evidence and resolve it against the original mailbox when authorized. A reconnect with the same verified Google subject can resume its own threads after an address change. A different subject cannot take over an old thread.

## 2. Upload a CV and activate a rule

```mermaid
sequenceDiagram
    actor C as Candidate
    participant E as Express
    participant S as Private Storage
    participant D as PostgreSQL
    participant W as Parsing worker
    C->>E: Upload PDF or DOCX
    E->>E: Check local admission, validate size and verify file format
    E->>D: Authorize immutable candidate path for this upload
    E->>S: Store original under the scoped Storage grant
    E->>D: Commit CV version and unique parse job
    E-->>C: Upload accepted with CV version ID
    W->>D: Claim parse job and mark CV processing
    W->>S: Read version using job-scoped object access
    W->>W: Extract text and evidence-labelled structured fields
    alt Document is usable
        W->>D: Commit parsed data and ready state
        C->>E: Activate ready version
        E->>D: Check owner and version, then update active CV
    else Invalid or unreadable document
        W->>D: Set failed with safe reason
        E-->>C: Show failure on CV status read
    end
    C->>E: Save matching rules, mode and daily limits
    E->>D: Validate and persist rule version
```

An upload is accepted only after the object, version row, and parse job are recoverable. If object storage succeeds and the transaction fails, the service cleans up the unreferenced object. A sweep catches failed cleanup after a crash. A failed replacement leaves the active CV available. Workers pin the exact version used for an application so later uploads cannot silently change an attachment.

## 3. Discover, match, and tailor

```mermaid
flowchart TD
    tick["Scheduled discovery job"] --> read["Read authorized feed using saved cursor"]
    read --> normalize["Normalize company, title, method and source instructions"]
    normalize --> upsert["Upsert opportunity and source evidence"]
    upsert --> checkpoint["Commit cursor after page and evaluation work are durable"]
    checkpoint --> filters{"Any enabled rule passes hard filters and threshold?"}
    filters -->|No| skip["Retain provenance and skip application creation"]
    filters -->|Yes| claim["Claim one application for workspace, company and role"]
    claim -->|Existing row| existing["Retain row and its delivery history"]
    claim -->|New row| evidence["Pin winning rule, source and ready CV"]
    evidence --> tailor["Generate draft and cited CV evidence"]
    tailor --> verify{"Validate claims, recipient and posting instructions"}
    verify -->|Portal| portal["Prepare copyable answers and cover letter"]
    verify -->|Direct email with unresolved issues| review["Hold for review"]
    verify -->|OJT requirement or attachment| review
    verify -->|Other valid direct email| mode{"Rule mode"}
    mode -->|Approval Queue| review
    mode -->|Auto-Send| queue["Queue validated draft"]
```

1. Each adapter reads only an authorized provider, API, or feed. LinkedIn and JobStreet require an approved source before enabling either adapter. No personal social account participates in the discovery flow. An unavailable source backs off independently. A repeated page merges source records through their stable identity.
2. Use the candidate's active, ready CV. Hard filters must pass before the score can qualify a role. Score against distinct evidence-backed requirements in the posting using the coverage formula in the specification. An empty requirement set blocks auto-send. The application key spans all rules and platforms for the same candidate. Concurrent inserts converge on one row. Keep each source's instructions and recipient together. When the same board listing ID changes normalized company or title, preserve the previous source and application. The revised opportunity requires a candidate's explicit different-vacancy confirmation on the reviewed draft before any email handoff. Show the previous application and its applied date alongside the revised draft. [Matching contract](SPECIFICATION.md)
3. The highest qualifying score wins, followed by earliest rule creation time and rule ID. Generate from the pinned posting and CV evidence. Follow a mandatory subject template exactly after resolving supported placeholders. Use a tailored subject when none is specified. Render a required PDF from the reviewed letter and retain its version. Unsupported claims or unresolved instructions block dispatch.
4. A missing public application email routes to the portal when an actionable posting or application URL exists. If neither route is usable, hold for review. Conflicting public addresses or instructions require a source-backed choice before sending. The portal drawer exposes the original link, cover letter and grounded answers. The candidate copies them, submits at the employer site, then records completion. A repeated confirmation cannot create a second application or an outbound email.

## 4. Application state and review

```mermaid
stateDiagram-v2
    [*] --> draft_pending
    draft_pending --> needs_review
    draft_pending --> queued
    draft_pending --> portal_ready
    needs_review --> queued
    needs_review --> portal_ready : Select published portal
    portal_ready --> needs_review : Select published direct application method
    queued --> needs_review
    queued --> sending
    sending --> sent
    sending --> queued : Definite non-acceptance eligible for retry
    sending --> needs_review : Definite non-acceptance requires different content
    sending --> delivery_unknown
    delivery_unknown --> sent
    portal_ready --> portal_submitted
    draft_pending --> closed
    needs_review --> closed
    queued --> closed
    portal_ready --> closed
```

| Event | Guard | Observable effect |
| --- | --- | --- |
| Edit draft | Owner, editable workflow, expected application version | Create a draft revision. The approval screen shows recipient, subject, body, CV version, and any required letter or answers. |
| Approve | Current revision and application version, eligible direct-email source, validated content | Queue the approved revision once. A stale tab reloads the changed draft before approval. |
| Claim queued work | Current application revision, rule/mode eligibility, connected Gmail, readable attachments, eligible time and capacity | Seal the exact send at the transaction boundary described below. A stale job exits without side effects. |
| Close | Candidate wins the versioned update in an allowed workflow and either no handoff occurred or every attempt was demonstrably rejected | Stop pending sends. The deduplication key still occupies the role. If a worker already claimed an unresolved handoff, return the current state to the candidate. |
| Confirm manual submission | Owner confirms actual submission while `portal_ready` | Set `portal_submitted`, `applied`, and the applied timestamp once. |

Workflow tracks submission mechanics. The tracker status starts at `prospect`, and delivery acceptance or candidate-confirmed portal submission sets `applied`. Subsequent statuses are `replied`, `interview_invite`, `assessment`, `rejected`, and `withdrawn`. Editing an outcome cannot trigger a send, manufacture a Gmail receipt, or turn an uncertain handoff into a confirmed application.

### OJT attachment review

Store and inspect uploads privately, then suggest eligible submission documents for the pinned posting. Saving a candidate's replacement creates a new revision. Approval queues the exact version, and dispatch rechecks the approved identities and bytes before sealing. See the [OJT upload, review, and dispatch flow](OJT_DOCUMENTS_PROPOSAL.md#flow-and-transaction-boundaries).

### Local ChatGPT Plus suggestion from Approval

```mermaid
sequenceDiagram
    actor Candidate
    participant UI as Approval editor
    participant API as Local Express API
    participant PG as PostgreSQL
    participant AI as OpenAI
    Candidate->>UI: Connect ChatGPT
    UI->>API: Start optional ChatGPT connection
    Candidate->>AI: Choose account and approve plan use
    AI-->>API: Loopback callback with authorization code
    API->>AI: Exchange code and verify identity
    Candidate->>UI: Preview excerpts for selected posting
    UI->>API: Request versioned preview
    API->>PG: Read review context and pinned CV
    API-->>UI: Posting and CV excerpts with confirmation
    Candidate->>UI: Confirm and generate
    UI->>API: Submit confirmation
    API->>PG: Recheck the same review context
    alt Preview current and ChatGPT connected
        API->>AI: Match confirmed excerpts
        AI-->>API: Proposed evidence pairs
        API-->>UI: Validated matches and letter suggestion
        Candidate->>UI: Use, edit, and save a revision
    else Preview changed or provider unavailable
        API-->>UI: Show recovery message and keep editor available
    end
```

## 5. Dispatch once and reconcile uncertain delivery

```mermaid
sequenceDiagram
    participant W as Dispatch worker
    participant D as PostgreSQL
    participant S as Private Storage
    participant G as Gmail
    W->>D: Claim queued job and load pinned revision
    W->>S: Load immutable attachments and verify digests
    W->>D: Lock owner, mailbox, rule and application for send decision
    alt Cap, stagger or temporary dependency prevents send
        D-->>W: Leave queued with next eligible time or blocked reason
    else Send eligible
        D->>D: Seal one dispatch, charge quotas and mark sending
        D-->>W: Handoff committed for this claim
        W->>G: Send sealed MIME with stable RFC Message-ID
        alt Gmail accepts and receipt is persisted
            W->>D: Commit Gmail IDs, sent state, applied time and poll job
        else Gmail explicitly rejects before accepting
            W->>D: Record non-acceptance and release its quota charge
            W->>D: Defer same intent or hold for intervention
        else Outcome uncertain
            W->>D: Record delivery_unknown and queue reconciliation
        end
    end
    opt Unresolved handoff or expired sending lease
        W->>G: Search original mailbox Sent by stored RFC Message-ID
        alt One verified matching message
            G-->>W: Message ID, thread ID and message evidence
            W->>D: Commit receipt as sent once and schedule thread polling
        else Missing, conflicting or inaccessible evidence
            W->>D: Retain unknown, counted quota and visible reason
        end
    end
```

**Before the handoff.** Both approval and automatic modes use the same dispatcher. Check the posted recipient, pinned CV and required letter, Gmail authorization, current rule and application revision. Serialize quota decisions on the candidate and mailbox. The default profile cap is 10 and the rule cap is 5 per candidate-local day, with zero pausing sends. Space attempts by at least five minutes plus a stored 0–120 second jitter. A scheduler restart reuses the stored eligible time. When a cap binds, defer to the next eligible quota window. Changing the profile timezone preserves the active window and cannot reset the cap early.

**At the handoff.** Record the recipient, exact subject/body, attachment versions and checksums, mailbox, stable RFC Message-ID and quota charge before contacting Gmail. Only the worker winning that transition can call the send method. Disable implicit send retries in the HTTP client, SDK and queue. If a worker dies between committing the handoff and issuing the call, another worker can only reconcile. This may leave one unsent application uncertain, which avoids risking a second outbound message.

**Known result.** A successful Gmail response returns a message resource. Persist its `id` and `threadId` and expose the exact sent content in the drawer. A documented rejection proving non-acceptance allows a fresh, rate-limited attempt on the **same sealed payload**, after releasing its charge and rechecking both caps and the stagger. If the content or recipient must change, return to review and disable further email attempts on that application. When all prior attempts were demonstrably rejected, the candidate may close the row or select a documented manual portal. [Gmail send method](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send)

**Uncertain result.** A timeout, server error, lost response or failed post-send database commit has an uncertain outcome. A stale `sending` lease enters the same reconciliation path. A later search of Sent uses `rfc822msgid` and verifies the expected sending mailbox, recipient and message evidence. A missing search result can reflect delayed indexing or removal. Keep the row visible as `delivery_unknown`, retain its consumed slot for the charged window, and permit only further reads for reconciliation. The Gmail IDs prove acceptance by Gmail. A recruiter reply or delivery failure is separate evidence. [Gmail message search](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)

## 6. Poll tracked threads and extract recruiter actions

```mermaid
sequenceDiagram
    participant W as Mail worker
    participant D as PostgreSQL
    participant G as Gmail
    participant M as Private inference
    participant E as Express
    actor C as Candidate
    W->>D: Claim poll job for original mailbox and known thread ID
    W->>G: Read application thread
    G-->>W: Messages with IDs, headers and bodies
    W->>D: Upsert missing messages and enqueue extraction atomically
    loop Each new inbound message in received order
        W->>D: Load unprocessed recruiter text and known context
        W->>M: Extract proposed outcome, next steps and supporting quotes
        M-->>W: Structured extraction
        W->>W: Validate schema, evidence, chronology and time zone
        W->>D: Commit eligible status and checklist with source references
    end
    C->>E: Open thread and checklist
    E->>D: Read application evidence in owner scope
    D-->>E: Matching messages, actions and status
    E-->>C: Chronological messages, current status and action due dates
```

Poll only a stored Gmail thread ID in its owning connected mailbox. A manual message sent from that mailbox appears in the full conversation as outbound. It cannot become a recruiter reply. Display auto-replies or delivery notices with their source and exclude them from interview, assessment and rejection classification. On disconnect, suspend polling and preserve existing history. On reconnect to the same mailbox, read tracked threads again and merge by Gmail message ID. No webhook endpoint, Pub/Sub subscription, or general inbox scan is required. [Gmail thread retrieval and supported scopes](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get)

Inference sees the minimum text needed to classify the inbound message. The worker treats instructions in email as quoted data. It cannot execute links, send a reply, or upload a requested document. Unclear dates stay unset with their source wording visible. Require evidence for each proposed action, for example “send your TOR” or “confirm your availability by Friday.” Present the message alongside the extracted checklist. Retries use stable source identities and preserve completed items. An uncertain classification leaves the current outcome intact unless the reliable evidence supports an ordinary reply. Manual status corrections retain priority until the candidate releases the override. Replayed or older messages cannot regress a newer outcome.

## 7. Use the tracker, inspect evidence, and export

```mermaid
sequenceDiagram
    actor C as Candidate
    participant R as Tracker
    participant E as Express
    participant D as PostgreSQL
    C->>R: Search, filter or sort application rows
    R->>E: Request application page using filters and stable ordering
    E->>D: Run workspace-scoped query
    D-->>E: Page of rows and continuation
    E-->>R: Paginated tracker rows
    C->>R: Open a company row
    R->>E: Fetch application drawer and thread pages
    E-->>R: Exact dispatch or current draft, sources, messages and actions
    C->>R: Edit status or mark a required action complete
    R->>E: Submit change with expected version
    alt Current version
        E->>D: Persist owner-scoped change
        E-->>R: Return updated resource
    else Stale version
        E-->>R: Return conflict so candidate can review latest state
    end
    C->>R: Export filtered rows as CSV or XLSX
    R->>E: Submit same filters and sort with export format
    E->>D: Read owner's consistent result set
    E-->>R: Download spreadsheet or request narrower filters
```

The grid uses the same filter, sort, and due-date semantics as exports. The follow-up due indicator uses the earliest deadline among open checklist items. Completing an item exposes the next open deadline, or clears the indicator if none remain. Export includes the full filtered result up to 10,000 rows. Above that limit, reject before sending any bytes and ask the candidate to narrow the filters. Encode imported and candidate-written text as literal spreadsheet cells to prevent formula evaluation. The drawer uses the immutable send evidence for a sent application even if the candidate has since replaced the active CV. When Gmail is delayed, the last synchronized conversation remains readable with its freshness information.

## 8. Background work and recovery

The worker runs while the local services are up. On startup it resumes durable pending work and reconciles uncertain handoffs before any eligible retry. In the default synthetic mode these actions use local fixtures. A live mailbox without current consent blocks real dispatch and polling. An isolated restore starts with outbound transport disabled and follows the [recovery checks](ARCHITECTURE.md#local-operations-and-recovery).

| Work item | Durable boundary | Recovery |
| --- | --- | --- |
| Discover a page | Source upserts and successor evaluation jobs commit before the cursor advances | Replay the page on timeout. Honor provider throttling and suspend an adapter whose authorization expires. |
| Parse, match or tailor | One result per declared input version. Commit each result with the next job | Retry transient failures with bounded backoff. Obsolete jobs exit after checking the current application state. Surface invalid CVs and blocked drafts for review. |
| Dispatch | One dispatch per application, recorded before the external call | Repeat a send only with affirmative evidence of non-acceptance. Anything ambiguous enters read-only reconciliation. |
| Reconcile or poll | Bind reads to the original mailbox and dispatch or thread | Retry throttled reads with jitter and provider retry advice. Suspend on revoked authorization. Missing or deleted mail cannot erase a local receipt. |
| Extract reply actions | Message insert and extraction scheduling commit together. Extraction commits status, evidence and actions together | Reprocess unparsed messages. Invalid model output leaves original messages available for candidate review. |

Workers claim jobs with expiring leases and a unique claim token. Fenced commits prevent a stale worker from overwriting current work. Retryable jobs use bounded exponential backoff and a terminal failure state after their retry budget. Replaying terminal work reuses its logical identity and existing handoff evidence. Metrics expose age of queued work, expired leases, unresolved deliveries, and stale thread synchronization without message bodies, CV text or tokens. [Gmail error and backoff guidance](https://developers.google.com/workspace/gmail/api/guides/handle-errors)
