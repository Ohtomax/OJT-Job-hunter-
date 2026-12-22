# Architecture

## Local runtime and data ownership

OJT Job Hunter runs as one candidate workspace on one PC. Express serves the built Vite app and the API from `http://127.0.0.1:3000`. PostgreSQL arbitrates every decision that could send mail. A local Supabase stack provides PostgreSQL and private Storage on persistent volumes. The browser opens directly into the workspace without an app account.

```mermaid
flowchart LR
    subgraph PC["Candidate's PC"]
      Browser["Candidate browser"] --> API["Express and React on IPv4 loopback"]
      API --> DB["Local PostgreSQL with RLS"]
      API --> Files["Local private Supabase Storage"]
      API --> Limits["Local Redis"]
      Worker["Local worker and scheduler"] --> DB
      Worker --> Files
      Worker --> Scanner["Local ClamAV"]
      Worker --> Model["Optional local model"]
      API --> Keys["OS-protected local credential store"]
      Worker --> Keys
    end
    API --> Google["Google consent and Gmail API when enabled"]
    Worker --> Google
    Worker --> Feeds["Authorized live feeds when enabled"]
    API --> ChatGPT["ChatGPT on explicit confirmation"]
```

| Component | Owns | Failure boundary |
| --- | --- | --- |
| Vite SPA | Profile and rule forms, document library, approval and portal queues, tracker and exports | Show the last successful read with its timestamp during an outage. Confirm mutations from the API before marking them complete. |
| Express API | Local request admission, Zod validation, workspace scope, database transactions, bounded file access and Google consent | Return typed errors with a request ID. Accept asynchronous work only when its input and job are durable. |
| PostgreSQL | Workspace ownership, canonical company/role identity, immutable send evidence, queue leases and cap accounting | A unique key and locked rows arbitrate competing workers. Use one transaction for a state change and the follow-on job. |
| Supabase Storage | Original CV bytes, generated letter PDFs and OJT documents in private bucket `candidate-files` | Write unique immutable paths and retain digests. A sweeper reconciles orphaned files and missing references. |
| Workers | Schedule discovery and polling, parse, match, tailor, dispatch, reconcile and extract | Lease jobs in PostgreSQL, bound concurrency per provider and mailbox, and expose delayed or terminal work. Restart at a durable boundary. |
| Optional providers | Authorized job data, Gmail acceptance and thread contents, consented ChatGPT analysis and drafting | Keep evidence of provenance and time. Provider outages change retry timing or workflow state. |

## Opportunity discovery architecture

Discovery shares the local workspace, Express API and PostgreSQL job queue. The SPA provides source controls and a dashboard. The [automation engine](AUTOMATION_ENGINE.md) defines acquisition policy. The [product specification](SPECIFICATION.md#discovery-requirements) defines user-visible behavior. Gmail, OJT documents and the tracker are available independently.

```mermaid
flowchart LR
    Boards["Approved employer boards"] --> Read["Fetch or isolated Playwright"]
    Read --> Parse["Validate JSON or parse HTML with Cheerio"]
    Alerts["Scoped local alerts"] --> Intake["Offline notification parser"]
    Parse --> Jobs["Job discovery and qualification"]
    Intake -->|Job listing| Jobs
    Intake -->|Project or group request| Leads["Lead filters and draft generation"]
    Jobs --> Apps["Existing application workflow"]
    Leads --> Proposals["Projects and client tracker"]
    Apps --> UI["Local dashboard and digest"]
    Proposals --> UI
    Health["Source activity and coverage"] --> UI
```

| Boundary | Responsibility | Invariant |
| --- | --- | --- |
| React workspace | Provide Dashboard, Sources, Freelancer Hunter and Facebook Client Hunter alongside the existing rules, approval, portal and tracker views. | Preserve deep links, candidate context, accessible navigation and query invalidation. |
| [Automation Center](SPECIFICATION.md#automation-center) | React reads activity and requests controls through the loopback API. The scheduler owns admission. The local worker owns the browser window and acts only on commands for its current run. | The SPA never connects to a browser debugging port or receives browser handles. The IDE has no runtime role. |
| Express modules | Add source settings, activity, lead preferences, lead review and digest projections. Reuse admission, Zod, local transaction scope and version checks. | Only catalog entries can be enabled. The group form can select a validated Facebook group root. No arbitrary targets or commands to click or send are accepted. |
| Discovery worker | Reuse [DiscoveryAdapter](../worker/src/adapters/discovery-feed.ts) for employer jobs. Keep the current leased page and qualification path. Add scoped receipt intake for delivered notifications. | Source approval, owner enablement and transport availability must all hold. Every method validates fields before persistence. |
| Browser process | Start only for reviewed browser sources or an explicit supported portal session. Pass one bounded operation with a deadline. | No reusable browsing profile, database authority or access to user files. Keep it separate from the UI test browser. |
| Domain and persistence | Keep job normalization and CV scoring in `packages/domain`. Add pure lead filters, reason codes and state guards. Store job and lead identities separately under the same workspace. | A project without a company, CV or job title is valid. A lead can never create an application, consume an email quota or inherit an OJT file. |
| Queue and budgets | Extend the existing PostgreSQL job kinds, scheduler, worker capability checks and local launcher together. Redis enforces shared request budgets. | No second queue service. Recheck source revision on commit and fence all worker writes. A broken browser adapter cannot block alerts or API sources. |

The source catalog, local launcher and worker must agree on permitted capabilities. Use small reusable utilities for bounded Fetch, HTML extraction and browser lifetime. Add Cheerio and a compatible worker-side Playwright dependency only in the tasks that exercise them. The [client's Playwright dependency](../client/package.json) currently serves tests. Do not introduce a separate agent runtime or depend on an external AI service for discovery.

The notification reader consumes only the approved local handoff. The intake worker also processes separately scheduled, permission-scoped page leases through the confined browser. Keep receipt handling outside Gmail polling, reply extraction and sent-mail reconciliation. Run deterministic selection first. Optional local inference may propose evidence-backed labels and wording. Validate every quote, amount and claim before displaying it. Keep new alert content out of the existing external drafting flow.

## Repository layout

The existing npm workspaces define the extension points below. The [README](../README.md) lists current setup and start commands.

```text
client/
  src/
    app/                        routing and query providers
    api/                        same-origin transport and typed contracts
    features/profile/           candidate settings, CV upload and version activation
    features/documents/         OJT document library and uploads
    features/rules/             rule editor, thresholds, caps and execution mode
    features/connections/       Gmail consent, connection and revocation
    features/tracker/           grid, status editor, export, drawer and checklist
    features/queues/            approval review and portal copy tools
    components/ui/              accessible inputs, table controls and loading states
server/
  src/
    http/                       Express entry point, route mounting and health probes
    middleware/                 local admission, rate limits, error mapping and request IDs
    modules/                    profile, CVs, rules, Gmail, applications and exports
      <module>/                 routes, validators, controller, service and repository
    integrations/               local Storage, Google OAuth, credential protection and Redis clients
worker/
  src/
    start.ts                    worker capabilities and scheduling loop
    queue/                      claims, leases, fencing and bounded retries
    handlers/                   discovery, CV parsing, evaluation, drafting, delivery and replies
    adapters/                   feed, Gmail, private inference and file rendering
packages/
  domain/                       pure rule evaluation, normalization and transition guards
supabase/
  migrations/                   reviewed schema, role grants, RLS and Storage policies
docs/                           baseline contracts, proposed extensions and acceptance criteria
```

Controllers validate and translate HTTP. Services implement business operations. Repositories own parameterized queries and transaction-scoped access. Workers call the same domain guards as HTTP handlers. Shared browser contracts contain public types only. The SPA keeps server state in TanStack Query and local UI state for filters, selection and unsaved edits. Use server pagination and stable sorts for the grid. Load long conversations progressively.

## Local request and workspace boundaries

1. Bind the web/API listener to IPv4 loopback. Keep database, Storage, Redis, scanner and optional model listeners on loopback or a private local service network. A development web server must also bind to loopback and proxy browser API requests through the same origin.
2. Validate the immediate peer and exact configured loopback `Host`, including the port. Reject foreign `Origin` values and cross-site API requests. Require the exact web origin for browser mutations and leave cross-origin API access disabled. Give the Google callback its separate browser-bound OAuth validation so a provider redirect can complete. Require OAuth initiation through the local origin. Ignore proxy headers as proof of locality.
3. Resolve the workspace UUID from the installation's private singleton record. Create the singleton and its profile idempotently during bootstrap. Scope each restricted database transaction to that UUID. RLS denies access with missing or mismatched context. Pool reuse cannot carry context across transactions. Requests cannot choose a workspace or supply a role.
4. Use owner-checked projections and operation-specific grants. The browser has no direct database access or general Storage access. Workers use scoped claims and fence writes with the current lease token. Separate local maintenance identities own migrations and provisioning. Runtime logins have neither table ownership nor RLS bypass.
5. Access to the running workspace follows access to the PC. Local browsers and processes admitted by the loopback boundary share the same workspace. Protect the candidate files, credentials and backups with OS account permissions. This release has no LAN, shared-PC user isolation or hosted access mode.

## Gmail authorization and mail access

The candidate explicitly starts Google OAuth from the local workspace. The API creates a short-lived single-use attempt with a random state digest, PKCE challenge/verifier, a one-time OIDC nonce, the workspace UUID and a binding to the initiating browser. Set a short-lived HttpOnly, SameSite=Lax binding cookie scoped to the callback path and omit Domain. Register the exact `http://127.0.0.1:3000/api/v1/gmail/callback` redirect for the local web OAuth client. On callback validate state, cookie, expiry, exact redirect URI and prior consumption, then exchange the code on the server. Validate the granted scopes and verify the Google ID token’s signature, issuer, audience, expiry and nonce. Bind the connection to the verified `sub`. Use Gmail's profile API to obtain the current mailbox address for display and sending. Redirect only to the fixed web connection screen. The workspace remains usable if consent is skipped or denied. [Google web-server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) · [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) · [Gmail profile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)

Request `openid` for the stable Google account identity and offline access to `gmail.send` and `gmail.readonly` for mail operations. A reconnect with the same verified subject can resume its historical connection even if the address changed. A distinct subject creates a different connection and never inherits a prior thread. Store the refresh token under authenticated envelope encryption with a random data key, wrapped by a local key kept outside the database in an OS-protected credential store. Bind cryptographic context to the candidate and stored connection identity. Store ciphertext, wrapped data key, nonce/tag and key reference in private columns. Decrypt only in the authorized workload, keep access tokens short-lived in memory, and rotate the wrapped key without journaling plaintext. A callback without a usable refresh grant cannot silently replace working credentials. On disconnect, the revocation handler can retain the current token in memory for one upstream call. Atomically disable local use and erase the stored envelope, then attempt Google revocation and discard the transient copy. A failed upstream call leaves local access disabled. Connection settings provide a link to the candidate’s Google account permissions to finish revocation if needed. A later connection to a different mailbox cannot take ownership of prior receipts.

The worker reads known thread IDs for confirmed Gmail applications. For uncertain submissions it can narrowly search the original mailbox’s Sent messages using the stored RFC Message-ID and verify the returned message. Raw Gmail data is limited to the candidate-visible application thread. Process only the text necessary for user-facing classification and action extraction on the PC. Disable model training and payload logging. The candidate sees what Gmail data the feature uses before connecting. Verify the Google OAuth configuration and applicable permissions before enabling a live mailbox. [Gmail scope classifications](https://developers.google.com/workspace/gmail/api/auth/scopes) · [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)

## Storage, ingestion and external content

OJT documents follow the same candidate authorization, scoped Storage grants, isolated inspection, immutable bytes, and recovery boundaries. The model receives posting excerpts and eligible document metadata, and Express and the worker validate the proposed matches. Sending a draft with an OJT requirement or attachment requires candidate approval of that revision. [OJT document contract](OJT_DOCUMENTS_PROPOSAL.md#selection-and-approval-rules)

The local Approval editor can use OpenAI Sign in with ChatGPT. Enable it explicitly in the loopback workspace. Express uses a temporary loopback callback, OAuth state, PKCE and a verified OIDC nonce, issuer and audience. It keeps access tokens in the API process, scoped to the local workspace. Only the installation identifier persists locally. After restarting, reconnecting or token expiry, the candidate signs in again as needed. This integration has no database schema, worker, or Gmail transport dependency. [OpenAI registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)

The application review transaction reads the selected posting and pinned CV before preview and before generation. Express binds confirmation to the workspace, application, version, source and serialized excerpts with a short-lived signed digest. It releases the database connection before inference. The model receives excerpt IDs and text, has no tools and can only suggest matches. Express validates those IDs and renders the draft from CV evidence. The browser holds the suggestion until the candidate chooses to use it. [OpenAI models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

- **Files.** Express bounds multipart size while streaming, validates type and magic bytes, and rejects unsupported content. Treat originals as quarantined until scanning and isolated parsing succeed. Apply CPU, memory, nesting, decompressed-size and time limits to parsing. Prevent external document references from opening network connections. Render letter PDFs from sanitized text and local templates. Block sends if required bytes are unreadable or a digest changes.
- **Storage identities.** Provision distinct server identities for the API and worker with the local Supabase Auth service, using operator-controlled claims and short-lived access tokens. For each operation a bounded database routine records an expiring `storage_grants` row for that workload's Auth UID, workspace, verb, exact bucket and object key. Workspace ownership or an active worker lease is required to create the grant. Storage RLS checks that row against the authenticated workload and the complete object path. Express checks attachment membership before signing a download URL for that object. Browsers have no bucket listing or direct write privilege. Treat signed links as bearer credentials until expiry. For private downloads, validate the exact configured loopback Storage origin, the signed-object route and the authorized object key. Listing links continue to require HTTPS. [Supabase Storage access control](https://supabase.com/docs/guides/storage/security/access-control)
- **Listings.** Approve each adapter by platform, territory, allowed fields, redistribution/retention terms and quotas before enabling it. A provider’s general scraping capability does not establish permission to retrieve LinkedIn or JobStreet listings. Keep adapters off without source rights. Restrict outbound requests to configured hosts and validated destinations. Treat a listing's apply URL as an external candidate navigation. Never use a candidate's social credentials, cookies or browser session to discover postings. [LinkedIn User Agreement](https://www.linkedin.com/legal/user-agreement) · [JobStreet Philippines terms](https://ph.jobstreet.com/terms)
- **Generated content.** Treat listing text, CV text and mail as untrusted input. Use deterministic evidence rules as the local fallback for drafting and reply extraction. An optional loopback model receives delimited evidence under a bounded schema and runs without tools, outbound network access or send privileges. Deterministic services validate claims, required subjects and recipients before any dispatch. Render imported thread content as escaped text. Do not load tracking pixels or external HTML in the drawer. Stream private exports under the candidate’s authorization and neutralize spreadsheet formulas at the serialization boundary.

Optional local inference keeps the existing versioned contracts. `tailor_application_v1` receives labelled posting and CV evidence and returns `model_version`, requirement-to-CV `mappings` and question `answers` with exact quotes. The worker validates references and writes the draft from the underlying evidence. `extract_reply_v1` receives the current reply text and returns proposed decisions and actions with supporting quotes. The worker validates each quote and resolves unambiguous dates before updating the tracker. Keep request and response bodies out of inference logs.

## Request and worker failure handling

| Boundary | Required behavior |
| --- | --- |
| HTTP input | Validate body, path, query and file metadata before business logic. Allowlist sorting fields, content types, redirect origins, filename extensions and export formats. Reject unknown writable fields. |
| Local browser | Enforce the loopback, Host and Origin rules. Use a restrictive CSP and referrer policy. Disable caching for private API responses, callbacks and redirects. The Gmail callback uses a top-level redirect and a single-use browser binding. |
| HTTP rate limit | Apply a shared Redis-backed limiter before business logic. Key coarse limits by the immediate loopback peer, then enforce workspace and endpoint limits after admission. Bound upload, export and OAuth independently. Return 429 with retry advice. Return 503 when protective admission cannot be enforced. Contract limits live in [SPECIFICATION.md](SPECIFICATION.md). |
| Response | Map typed service errors into the shared error envelope with a server-issued request ID. Return field names and safe validation reasons. Never return stack traces, provider payloads, database errors, tokens, message bodies or CV contents in an error. The browser displays conflicts and refetches before another edit. |
| Database jobs | Persist claim, lease, attempt count, availability time and logical job identity. Keep provider calls outside database transactions. Retry idempotent reads and computations with capped exponential backoff and jitter, respecting provider retry advice. A failed attempt stays inspectable through its safe reason. |
| Gmail dispatch | Serialize on the candidate, verify the rule and quota, and seal one intent per application before handing bytes to Gmail. An ambiguous handoff enters reconciliation. Prevent SDK, HTTP proxy and job retries from resending the message. See the [dispatch sequence and failure matrix](SYSTEM_FLOW.md). |
| Observability | Record opaque request/job IDs, operation, state transition, latency and safe reason. Monitor worker lease age, provider throttling, parse failures, permission expiry, unknown sends, and tracker latency. Exclude email addresses, tokens, callback query strings, file links and user content from logs, traces and metrics. |

## Local operations and recovery

Start PostgreSQL, private Storage, Redis and the scanner before accepting work. Apply the local migrations and bootstrap the workspace before starting the worker and serving the browser. Startup is repeatable and reports missing prerequisites without printing credentials. Keep API and worker processes separate so parsing or provider delays cannot exhaust HTTP capacity. On shutdown, stop claiming work, drain active reads and leave leases and possible external handoffs recoverable. Scheduled discovery and polling run only while the services are up. No public webhook is required.

Default to synthetic providers with live traffic disabled. Use separate local datasets for synthetic runs and real applications. Enable authorized feeds, a designated test mailbox or live Gmail deliberately. Test-mailbox mode restricts recipients to a configured allowlist. Keep real provider secrets out of the repository, browser, logs and build artifacts. If live sending lacks configuration or consent, keep drafts and dispatch evidence intact and block the handoff. Display which provider mode is active.

Back up PostgreSQL and private Storage objects together with a manifest and digests. Keep backup copies protected outside the live data directory. Document how to recover the local wrapping key separately or reconnect Gmail. Restore into an isolated local workspace with outbound transport disabled, then verify attachment digests and workspace scope. Compare the rollback interval against Gmail Sent before enabling dispatch. A restored database may lack send records and RFC Message-IDs for real outbound messages. Keep dispatch paused until sent evidence is reconstructed or remaining ambiguity is blocked. The recovery targets are a 24-hour maximum loss window for recoverable artifacts and an 8-hour restore drill.

Starting a fresh installation and importing existing workspace data are separate operations. For a one-time import, select one existing candidate and preserve that candidate's UUID, selected records and object paths. Keep outbound transport disabled, validate the imported evidence and require a fresh mailbox connection. There is no automatic pull from a hosted database.

Provide a local erase procedure with explicit confirmation. Stop jobs and revoke mailbox access, remove candidate-owned records and private files, and document how to remove retained backups and local credential material. The Gmail mailbox remains under the candidate's control.

### Owner-approved local page sources

The [page scan extension](SPECIFICATION.md#approved-local-project-and-group-page-scans--17-december-2026) adds an independent scheduler to the local intake worker. Only a fixed Freelancer category and canonical Facebook group roots can produce page work. The catalog specifies exact read and link destinations. A scan holds a durable intake lease and a shared slot for browser work. The existing lead pipeline owns all matching, drafts and tracker transitions. Platform credentials, personal profiles and job qualification remain outside this path.

### Local ChatGPT opportunity analysis

The local Express process owns both the optional ChatGPT plan connection and per-module consent. A single serialized loop selects one eligible page match, releases the database before inference, then rechecks consent and eligibility before writing a validated analysis. The signed-in plan is never passed to a worker. Inactive modules make no requests. Origin checks and candidate transactions apply to the controls. Model output is untrusted plain text with no tool, navigation, mail, submission or tracker authority.

### AI Job Hunter

[Job search](AI_JOB_SEARCH_PROPOSAL.md) runs in the local API beside the ChatGPT connection. Serialize provider requests per workspace, release DB transactions during inference, and expire in-memory authorization on disconnection or restart. The web tool sees only approved public criteria and a fixed domain filter. The private analysis path has no tools. Accept search evidence only from a completed search and provider citations. The API never crawls a model URL. Independently registered sources still enter the existing worker and qualification pipeline. A web hit may link to a matching verified record. Only qualified current applications can enter analysis and draft generation. Enforce an application hold before ordinary tailoring can queue a managed email. Use existing document, delivery and tracker controls.

### Job notification bridge

Use an optional local rule producer outside the API. Process only the matched message in memory, consult a read-only loopback source gate, and publish through the existing owner-only notification directory. Only the worker consumes deliveries. Existing discovery storage, retention, local permissions, search-session consent and the employer-domain allowlist remain authoritative. No new mailbox permission or persistent data model is required.

### Direct job page searches

Use the local registered discovery worker, scoped browser slot, Playwright document interception, pinned public HTTPS reader and Cheerio. Bind each fixed search to a platform, exact URL including any query, canonical numeric job paths and a bounded sequential detail budget. Restrict each follow-up to an ID from the admitted index. Never send CV data, free-form rule text or account state to either site. Keep the existing independent job alert, AI consent, manual portal and application controls.

### Automatic email run lifecycle

One dedicated database connection holds a run-scoped advisory lock for an explicitly authorized part-time email session. The API records a draft-specific intent in the same transaction as the AI finding and dispatch job. The worker checks the lock owner, deadline, active CV, mailbox, rule, source revision, pause state and shared dispatch ledger during admission. Failure rolls back the reservation and returns the draft to review. Browser search, portal assistance and email submission remain separate capabilities.

### Selected-tab job assistance

The optional [local Chrome popup](LOCAL_WORKSPACE.md#selected-job-in-chrome) runs only on invocation. It uses the active tab grant for an individual posting and a previously linked loopback document. The popup pins tab and document IDs, checks the current URL again at each action and stores only the workspace IDs and expiry in extension session storage. Expired links are rejected and removed on the next open. There are no host grants, background listeners, content scripts or direct extension network calls.

The local React panel accepts a single bounded posting event as untrusted input. The owner selects evidence and consents before the app calls `POST /api/v1/job-ai/selected`. The server validates the canonical job identity, active CV, chosen excerpts, discovery controls and provider availability. It reuses the assessment and letter validation pipeline, rechecks the profile after generation and returns a non-cacheable response. No database writes are made for this handoff. Only a separately released letter with a matching canonical URL and current expiry is exposed to the popup. The popup never receives the CV, account details or job history.

### Discovery-only processing · 18 December 2026

The [Phase 2 exception](PHASE_2_JOB_ASSISTANT.md) adds an optional local cover letter from a current, recommended assessment. The API checks the discovery decision and approved CV evidence again. The extension may request the exact released letter from its linked workspace for up to ten minutes. Discovery workers retain their existing authority.

[Phase 1](PHASE_1_JOB_DISCOVERY.md) separates PH browser and mail observations from the application worker. A workspace-scoped decision and notice are durable even without AI. The local API owns one bounded, opt-in discovery agent. Private planning has no tools. The web tool receives only catalog terms and optional approved public employer/title pairs. Database transactions are closed across inference. Refresh version and authority checks on both sides of each call. The browser catalog, network limits, credentials boundary and selected-tab permissions are unchanged. Public web citations are leads with independent retention. No path from the agent to application or delivery writes exists.

### Overnight Agent

The loopback API coordinates [Overnight Agent](OVERNIGHT_AGENT.md) with a durable PostgreSQL journal. The existing workers still own acquisition, scheduling, source permissions and request budgets. A run references selected source revisions and current job or lead decisions. Only the API process holds approved résumé excerpts and calls the existing ChatGPT client. The journal cannot renew AI sharing after a restart. The run capability has no connection to application creation, dispatch, portal automation or bidding.

## Local study module

The /study React page uses candidate requests and the shared ChatGPT controls. Its Express routes are mounted only in local mode. One generation uses the existing bounded text integration with lesson settings only. Study reads and grading use owner transactions without provider access. No CV, mail, applications, browser or discovery workers participate.
