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

## 9. Automatic discovery

Sections 9–13 cover automatic discovery, lead review, assisted portal review, Dashboard and Automation Center. The [automation engine](AUTOMATION_ENGINE.md) defines trusted sources, acquisition limits and recovery. [FR-12 through FR-20](SPECIFICATION.md#discovery-requirements) define what the user sees.

```mermaid
flowchart TD
    Setup["Choose sources and preferences once"] --> Ready{"Enabled and permitted?"}
    Ready -->|No| Stop["Show source reason and skip"]
    Ready -->|Yes| Trigger{"What is due?"}
    Trigger -->|Employer scan| Read["Read a registered board or career page"]
    Trigger -->|Delivered alert| Parse["Validate receipt and split items offline"]
    Read --> Validate["Verify structure, identity, evidence and links"]
    Parse --> Validate
    Validate -->|Insufficient| Limited["Record reason and safe job preview if possible"]
    Validate -->|Job| Role["Merge job source and queue evaluation"]
    Validate -->|Project or client| Lead["Merge lead and queue separate evaluation"]
    Role -->|LinkedIn or JobStreet PH scan or alert| Board["Evaluate and store a discovery decision"]
    Board --> Digest
    Role -->|Application-eligible employer source| Match["Apply job rules and CV evidence"]
    Match -->|Qualified| Existing["Continue section 3 with pinned evidence"]
    Lead --> Filter["Check buyer intent and module preferences"]
    Filter -->|Matched| Proposal["Explain fit and prepare a permitted draft"]
    Existing --> Digest["Refresh dashboard from committed records"]
    Proposal --> Digest
    Limited --> Health["Update source coverage"]
```

1. The user can enable project pages, public group pages or supported notifications independently of employer sources and job rules. The dashboard indicates missing prerequisites. A blocked Facebook source does not delay job or project discovery.
2. For an employer pull, reserve the due source and rule revision once. For project and group pages, reserve the source revision without job rules. Read the next page outside the database transaction. For an alert, claim a sealed local delivery by source and fingerprint. Check that the source still permits the operation. A source pause prevents new reads. At commit, discard results of stale or cancelled work.
3. For jobs, preserve the existing company and role identity and board attribution. Use the canonical posting link for individual LinkedIn and JobStreet PH vacancies. Follow the [discovery-only dashboard flow](#local-board-discovery-dashboard) for those four channels. An incomplete alert with employer, role and a safe link can appear as a preview. A later complete observation replaces that preview. Alert text cannot introduce an email recipient. Re-evaluate against active rules and CV evidence. Without a ready CV, retain valid observations and show the setup requirement. Schedule evaluation on activation for current eligible observations before reporting coverage as matched.
4. For projects and group posts, route by the registered source module. Reject an item that attempts to reclassify itself. The entire bounded receipt, its reason counts, resulting records and follow-on work commit together. Remove the local delivery only after commit. Reclaiming an expired lease must reuse the receipt key.
5. Commit each board page with source changes, dependent jobs and the expected checkpoint. If the worker crashes before commit, replay that page. After commit, a repeated page preserves decisions. Resume from the last committed point after sleep. Do not count incomplete snapshots as successful empty searches.

## 10. Project and client review

1. Normalize each permitted entry and check [lead identity](DATA_SCHEMA.md#discovery-data). Keep separate records for similar briefs with different stable IDs. Suppress duplicate cards for one project delivered in multiple digests.
2. Evaluate [module preferences and intent](CLIENT_HUNTER_PROPOSAL.md#preferences-and-ranking). Record explicit reasons and unknowns. Put ambiguous but attributable requests in review. Suppress confirmed seller advertisements, expired projects and disallowed contact. A failed model call leaves deterministic matching available.
3. A new qualifying item receives a first match time, supporting excerpt and a draft when evidence and contact instructions permit. An edited draft survives reprocessing. Flag material changes for review. Recheck the lead version and source eligibility before publishing the result.
4. The user may save, edit or dismiss, follow the original link and record a bid or contact. A link click or copy has no external effect on behalf of the app. A confirmed action starts the [outcome and reminder workflow](CLIENT_HUNTER_PROPOSAL.md#tracking-and-privacy). Reminders only appear locally.
5. Disabling a source stops further acquisition. Historical records remain subject to retention. Deleting an item removes its draft, references and reminder. A pending evaluation for a missing item exits safely. Neither module creates an application, attachment, email job or Messenger request.

## 11. Assisted portal review

This is an optional extension of FR-10. It never changes the meaning of `portal_submitted`.

1. In `portal_ready`, show the original destination, supported fields, values, CV evidence and any unknown answers. Unknown answers remain blank. A portal without a permitted and tested form adapter keeps the manual copy workflow.
2. The candidate chooses assistance for that exact draft. The API verifies the owner, application version, pinned draft, approved origin and browser availability. Allow one visible local session per application, with a ten-minute maximum. Recheck eligibility before filling. Do not expose draft contents to an arbitrary URL.
3. Fill only the reviewed fields in a verified, non-autosaving form. Stop on a page change, unexpected question, upload, consent, unsupported field, challenge, login or version mismatch. No worker submits a form or checks a declaration. Keep the draft available for manual completion if assistance fails.
4. On a safe handoff, relinquish automation to the candidate for final review and submission. A close, expiry, restart or ambiguous result leaves the app in `portal_ready`. The user can then confirm an actual submission using the existing version-checked command. Never retry a possible external action.

## 12. Dashboard and recovery

Open the dashboard for the profile's current day, optionally changing date, module or source. Read totals and paged digest cards from a consistent snapshot. Each card links to its original job, project or client view. Show source names, last success, delivery time, limited coverage, blocked sources and current follow-ups. Keep simulated activity clearly identified and separate from live totals.

| Event | Required result |
| --- | --- |
| Job board returns a valid empty list | Display zero results and the check time. Keep verified listing evidence separate from a successful check. |
| Notification reader runs without any deliveries | Keep prior delivery time or show unverified. Do not claim there were no available jobs or clients. |
| Unsupported markup, expired permission or unsafe URL | Record the source-specific reason, stop unsafe work and retain the last successful view. |
| Throttling or offline computer | Defer with a next attempt time. Other sources continue within their budgets. |
| Two workers process one delivery | One receipt commits, one lead or job per stable identity, one digest card per first match. |
| Restored backup | Keep all live sources, notification intake, browser sessions and outbound actions paused. Expire retained items, verify owner and check prior delivery evidence before resuming. |

## 13. Automation Center controls

1. Open **Automation Center** from the local dashboard. Read the saved preference and current run status independently. Closing the tab stops UI refreshes only. Reopening it reads the latest committed state.
2. Select **Visible** or **Background**. Save with the displayed settings version. Show the new preference after success and keep the active run's actual mode visible. On a conflict, reload settings before retrying.
3. Choose **Show Browser** for a visible scan. Focus only its existing local window. A request arriving after that run ends must never open another window or trigger a new scan. For headless work, offer to change the next launch instead.
4. Choose **Pause discovery** to prevent new intake. Show **Pausing** while admitted reads finish, then **Paused**. Resume from durable progress without changing individual source settings. Pause survives a restart.
5. To interrupt just one active scan, choose **Stop run**. Display **Stopping** until cleanup is confirmed. If the run finished first, show its actual result. Preserve prior committed pages and leave other sources, queued applications and assisted sessions alone.
6. Launch **Assisted** from an eligible portal draft using the [review workflow](#11-assisted-portal-review). Returning to the dashboard or showing a browser window never confirms an application.

### Local project page flow

The owner enables a registered project index or adds and enables a permitted group under Sources. A due scan claims a local intake lease, validates current source settings and reads only that page. Stop, pause, a changed revision or restore hold prevents ingestion. Recognized records enter the existing module-specific lead flow. A login wall or changed markup records a failure in Sources. Opening a link, bidding and contacting remain manual.

### Automatic opportunity analysis

The owner connects ChatGPT, chooses a module, approves skill labels and a request limit, and explicitly starts analysis. Existing and incoming eligible page matches are analyzed in order. The API shows status while no new work is available. A valid result adds fit, evidence, risks and a suggested proposal or response. The owner can use it in the editor and save a revision. Disabling analysis stops new calls and discards pending results. No client contact or application action follows.

### AI job search and application

Select a rule and sharing scope → preview public criteria → authorize a bounded run → search approved job domains → show cited leads → cross-check enabled employer boards and licensed feeds → apply the existing CV and rule gates → analyze verified matches with approved evidence → prepare a versioned application. Keep the latest manual edits. A portal waits for candidate submission. Direct applications require review unless both the rule and run explicitly allow automatic delivery and all independent checks pass. The worker alone dispatches. Show review reasons, actual submissions and replies using the existing tracker. Stopping a search stops future AI requests and discards pending results. It cannot recall mail or cancel a separately queued dispatch.

### LinkedIn and JobStreet notifications

An owner-configured rule selects incoming job alerts. The local producer checks the workspace channel, validates trusted delivery and sender evidence and extracts bounded public fields. Only a sanitized notification enters the private handoff. The worker uses the existing source lease and receipt transaction. Safe incomplete alerts appear in Sources and Dashboard. Detailed alerts enter the discovery-only evaluator with unverified availability. Alerts never create application records or authorize submission. The owner can include public employer and role pairs in a bounded AI search. A web citation needs independent verification before AI drafting. No link or mail is opened by this handoff.

### Direct board search

The owner enables the approved LinkedIn or JobStreet PH part-time search in Job sources. The scheduler checks the first public page and linked descriptions, then records accepted observations, duplicate counts and failures. Recent links are visible from the source. Keep barriers across cleanup and restart. Review the reason and the approved method before re-enabling a suspended board. A successful alert never clears a browser block.

### Local board discovery dashboard

1. A board observation or authenticated alert enters the [discovery-only workflow](PHASE_1_JOB_DISCOVERY.md). Combine observations by owner, board and canonical job link. Preserve the contributing methods, upgrade incomplete evidence and retain different job IDs separately. Exclude simulated activity. Keep existing applications unchanged, including when a board shares an employer and title with another source.
2. Evaluate enabled rules against the active CV using the discovery policy. Require explicit part-time work, remote PH eligibility, relevant web development, a verified opening and at least 70% skill coverage. Show the effective minimum, failed checks, missing facts and skill gaps. Store results without waiting for ChatGPT. New qualifying vacancies receive one in-app notice. Rule or CV changes, stale observations and expired listings suppress outdated advice and notices.
3. Open **Dashboard → Discovered jobs**. The selected day uses the profile time zone and applies to first discoveries and the existing application digest. Other discovery metrics and the list cover retained vacancies. The source filter follows original observations. Shared vacancies count once across methods. Review operating state, per-channel evidence, latest check, delivery and recovery steps in **Source health** or **Sources**. A scheduled check or an enabled mail channel cannot prove a listing arrived.
4. Search job titles, companies and descriptions. Choose filters or sort by rank, score, first discovery, company, title or pending AI. Select a title or notice to open the same evidence drawer. Inspect the original posting, dates, missing requirements, current score and any grounded assessment. **Mark read** acknowledges the notice locally. Opening the drawer or receiving an assessment leaves its read state unchanged. Dashboard data refreshes on focus and within 45 seconds, with five-second polling for running checks. Failed refreshes label saved results as potentially outdated.
5. In **AI job search**, select a rule and evidence, choose the optional web search and explicitly start a bounded analysis session. Keep employer web leads separately attributed and unverified. Direct retrieval and deterministic matching remain independent of the session. AI results update the existing vacancy only when its evidence is still current. Stopping, disconnecting or restarting requires renewed consent before another provider call. This flow creates no applications, drafts, emails or portal actions.

6. With [local letter preparation](PHASE_2_JOB_ASSISTANT.md) explicitly enabled, reuse current recommended requirement and CV pairs to prepare a cover letter. Review **Prepared letters** on the same screen. If the posting, CV, rules or source become invalid, suppress the letter. Preparation creates no Tracker record, application draft or delivery. Any Chrome handoff requires its own explicit release.

### Automatic part-time application run

Select the rule, evidence, time window and email limit once. Monitor verified new postings, assess, check supported answers and queue only explicit employer email applications. Recheck the running session before handoff. Stop prevents new handoffs. Keep pending receipts under reconciliation, and display blocked or skipped outcomes in the run summary.

### One selected job

The owner [links a workspace tab](LOCAL_WORKSPACE.md#selected-job-in-chrome), opens a public job and sends its visible details. The local panel displays the extracted text before sharing. The owner chooses CV evidence and authorizes one assessment. On success the panel displays findings and a letter. The owner may release the letter for the same job and explicitly copy or insert it. Changed job IDs, unavailable tabs, expired selections and revoked release prevent transfer. Unsupported forms remain manual. Clearing or leaving the workspace page discards the selection. This flow creates no tracker, dispatch or submission event.

### Overnight Agent

1. Open AI job search → Overnight Agent. Select a current CV, saved rule, platform methods, duration, cadence and minimum match. For AI assistance select permitted evidence and confirm sharing for this run. Cover letters and proposal suggestions require the preparation switch.
2. The journal admits a bounded cycle. Existing source workers and Mail intake keep their own permissions and timing. The cycle records current normalized matches and can include scoped unverified alerts in its report. An optional AI call prioritizes existing opportunities, then assesses eligible items without controlling a personal browser tab.
3. A verified recommendation can become a local letter or a separate freelance suggestion. Unsupported screening questions remain for the user. Review the result in the workspace and use the selected-job extension only for an explicitly released letter.
4. The run records pause, stop, partial work and completed cycles. A restart requires AI confirmation again. At the end, review the report, source outcomes and current drafts. See [the full contract](OVERNIGHT_AGENT.md).

## Study sessions

Generate sends the confirmed topic and settings once through the shared ChatGPT connection. Validation precedes the insert and no database transaction spans inference. Failure leaves prior lessons intact. A saved quiz can run without ChatGPT. The server grades the entire quiz or the previous attempt’s missed indices, records the attempt once and returns the review. Identical retries reuse the result. Practice records never overwrite full scores.
