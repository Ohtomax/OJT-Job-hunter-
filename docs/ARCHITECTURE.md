# Architecture

## Deployment and data ownership

OJT Job Hunter serves individual candidates. Each candidate owns a separate set of rules, CV versions, applications, mailbox grants and exports. Supabase Auth establishes candidate identity. Express authorizes candidate operations. PostgreSQL arbitrates every decision that could send mail. AWS hosts the frontend, API, workers and private inference. Supabase hosts the operational database and candidate files.

```mermaid
flowchart LR
    Candidate["Candidate browser"] --> Edge["CloudFront over HTTPS"]
    Edge --> Web["Private S3 bucket for Vite assets"]
    Edge --> ALB["Application Load Balancer"]
    ALB --> API["Express API on ECS Fargate"]
    Candidate --> Auth["Supabase Auth"]
    API --> Auth
    API --> DB["Supabase PostgreSQL with RLS"]
    API --> Files["Private Supabase Storage"]
    API --> Limit["Shared Redis rate limits"]
    API --> Google["Google OAuth and Gmail API"]
    Worker["ECS Fargate workers"] --> DB
    Worker --> Files
    Worker --> Feeds["Authorized listing APIs or feeds"]
    Worker --> Model["Private model inference on AWS"]
    Worker --> Google
    API --> Keys["AWS KMS and Secrets Manager"]
    Worker --> Keys
```

| Component | Owns | Failure boundary |
| --- | --- | --- |
| Vite SPA | Sign-in, profile and rule forms, approval and portal queues, grid, drawer, export download | Show the last successful read with its timestamp during an outage. Confirm mutations from the API before marking them complete. Clear tenant caches on session change. |
| Express API | JWT verification, Zod validation, owner checks, Postgres transactions, bounded file access, Google consent and tracker reads | Return typed errors with a request ID. Accept asynchronous work only when its input and job are durable. |
| PostgreSQL | Tenant ownership, canonical company/role identity, immutable send evidence, queue leases and cap accounting | A unique key and locked rows arbitrate competing workers. Use one transaction for a state change and the follow-on job. |
| Supabase Storage | Original CV bytes, generated letter PDFs and OJT documents in private bucket `candidate-files` | Write unique immutable paths and retain digests. A sweeper reconciles orphaned files and missing references. |
| Workers | Schedule discovery and polling, parse, match, tailor, dispatch, reconcile and extract | Lease jobs in PostgreSQL, bound concurrency per provider and mailbox, and expose delayed or terminal work. Each replica can restart at a durable boundary. |
| External providers | Authorized job data, Gmail acceptance, thread contents, structured inference | Keep evidence of provenance and time. Provider outages change retry timing or workflow state. |

## Planned repository layout

Each path below describes an implementation boundary for the approved build. The root npm workspace will expose the setup and start commands in the [README](../README.md).

```text
client/
  src/
    app/                        routing, Supabase session and query providers
    api/                        shared bearer-token transport and typed contracts
    features/profile/           candidate settings, CV upload and version activation
    features/rules/             rule editor, thresholds, caps and execution mode
    features/connections/       Gmail consent, connection and revocation
    features/tracker/           grid, status editor, export, drawer and checklist
    features/queues/            approval review and portal copy tools
    components/ui/              accessible inputs, table controls and loading states
server/
  src/
    http/                       Express entry point, route mounting and health probes
    middleware/                 rate limits, JWT verification, error mapping and request IDs
    modules/                    profile, CVs, rules, Gmail, applications and exports
      <module>/                 routes, validators, controller, service and repository
    integrations/               Supabase Auth/Storage, Google OAuth, KMS and Redis clients
worker/
  src/
    scheduler/                  enqueue due work and cap recovery concurrency
    queue/                      claims, leases, fencing and bounded retries
    handlers/                   discovery, CV parsing, evaluation, drafting, delivery and replies
    adapters/                   feed, Gmail, private inference and file rendering
packages/
  contracts/                    public DTOs, enums, validators and error codes
  domain/                       pure rule evaluation, normalization and transition guards
  persistence/                  typed, parameterized data access and transaction boundaries
supabase/
  migrations/                   reviewed schema, role grants, RLS and Storage policies
infra/                          AWS deployment definitions and operational runbooks
docs/                           approved design and acceptance criteria
```

Controllers validate and translate HTTP. Services implement business operations. Repositories own parameterized queries and transaction-scoped access. Workers call the same domain guards as HTTP handlers. Shared browser contracts contain public types only. The SPA keeps server state in TanStack Query and local UI state for filters, selection and unsaved edits. Use server pagination and stable sorts for the grid. Load long conversations progressively.

## Identity and authorization

1. The SPA signs up, confirms email, signs in, handles password recovery and refreshes a Supabase Auth session with the project’s public client key. Use PKCE with exact redirect destinations. Keep the verifier and session in tab-scoped session storage across reloads and the Google consent round trip. Exchange a single-use Auth callback code in the originating tab and remove it from browser history immediately. For an email link opened on another device or tab, support confirmation/recovery by entering the Supabase email verification code in the initiating form. Keep access and refresh tokens out of URLs, logs and analytics. Sign-out, account switch and permanent refresh failure clear session data, private query caches and pending forms.
2. Each product request carries the short-lived Supabase access token as a Bearer credential. Express verifies the asymmetric signature against the configured project's cached JWKS, the allowed algorithm, issuer, audience, expiry and validity window. Refresh keys on an unknown key ID with bounded retries. Require a confirmed candidate identity, the expected authenticated role and a valid UUID subject. Exclude workload accounts using trusted provisioning metadata. The subject is the candidate ID. A failed authentication gets 401. The SPA may refresh once for an expired token. An unsafe mutation may only be resubmitted when its concurrency/replay contract permits it. [Supabase JWT verification](https://supabase.com/docs/guides/auth/jwts)
3. The API opens a short transaction as a restricted database login, sets its verified subject as transaction-local context and runs an owner-filtered query or narrowly granted database operation. Postgres RLS independently enforces the same owner. Unset context denies access. Pool reuse cannot retain a previous owner's context. Keep product and internal schemas outside the public Data API. Use owner-checked projections and operation-specific grants. Ordinary candidates cannot call worker operations, read secrets or update a sent snapshot. Two users get the same 404 for an absent or foreign resource. [Supabase RLS](https://supabase.com/docs/guides/database/postgres/row-level-security)
4. Provision candidate profile defaults idempotently for confirmed accounts. Public probes, Supabase-managed auth redirects and Google's state-bound callback are the only unauthenticated entry points used by the client flow. OAuth state authorizes exactly one callback for the candidate who initiated it. Application requests have no administrative role selector. Operator migrations and maintenance use separately authorized identities.
5. Run database connections with certificate and hostname verification, a trusted CA and bounded pool sizes across the maximum API/worker replica count. A worker claims work through a narrow scheduler grant, then processes candidate data with an owner- and job-scoped grant. Fence completion by current lease token. Runtime logins have neither table ownership nor RLS bypass. Put elevated helper functions behind fixed search paths, explicit grants, argument validation and ownership checks. [Supabase PostgreSQL connections](https://supabase.com/docs/guides/database/connecting-to-postgres)

## Gmail authorization and mail access

The authenticated candidate explicitly starts Google OAuth. The API creates a short-lived single-use attempt with a random state digest, PKCE challenge/verifier, a one-time OIDC nonce, initiating user and a binding to the initiating browser. Set the binding cookie HttpOnly, SameSite=Lax, Secure in hosted environments and scoped to the callback path. On callback validate state, cookie, expiry, exact redirect URI and prior consumption, then exchange the code on the server. Validate the granted scopes and verify the Google ID token’s signature, issuer, audience, expiry and nonce. Bind the connection to the verified `sub`. Use Gmail's profile API to obtain the current mailbox address for display and sending. Redirect only to the fixed web connection screen. The candidate's Gmail address may differ from their Supabase sign-in address. [Google web-server OAuth](https://developers.google.com/identity/protocols/oauth2/web-server) · [Google OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect) · [Gmail profile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile)

Request `openid` for the stable Google account identity and offline access to `gmail.send` and `gmail.readonly` for mail operations. A reconnect with the same verified subject can resume its historical connection even if the address changed. A distinct subject creates a different connection and never inherits a prior thread. Store the refresh token under authenticated envelope encryption with a random data key, protected by AWS KMS. Bind cryptographic context to the candidate and stored connection identity. Store ciphertext, wrapped data key, nonce/tag and key reference in private columns. Decrypt only in the authorized workload, keep access tokens short-lived in memory, and rotate the wrapped key without journaling plaintext. A callback without a usable refresh grant cannot silently replace working credentials. On disconnect, the revocation handler can retain the current token in memory for one upstream call. Atomically disable local use and erase the stored envelope, then attempt Google revocation and discard the transient copy. A failed upstream call leaves local access disabled. Connection settings provide a link to the candidate’s Google account permissions to finish revocation if needed. A later connection to a different mailbox cannot take ownership of prior receipts. [AWS KMS cryptography](https://docs.aws.amazon.com/kms/latest/developerguide/kms-cryptography.html)

The worker reads known thread IDs for confirmed Gmail applications. For uncertain submissions it can narrowly search the original mailbox’s Sent messages using the stored RFC Message-ID and verify the returned message. Raw Gmail data is limited to the candidate-visible application thread. Process only the text necessary for user-facing classification and action extraction in a private AWS inference service. Disable model training, provider retention and payload logging. The candidate sees what Gmail data the feature uses before connecting. Public rollout requires the applicable Google verification and restricted-scope assessment or a documented applicable exemption. [Gmail scope classifications](https://developers.google.com/workspace/gmail/api/auth/scopes) · [Google Workspace user data policy](https://developers.google.com/workspace/workspace-api-user-data-developer-policy)

## Storage, ingestion and external content

OJT documents follow the same candidate authorization, scoped Storage grants, isolated inspection, immutable bytes, and recovery boundaries. The model receives posting excerpts and eligible document metadata, and Express and the worker validate the proposed matches. Sending a draft with an OJT requirement or attachment requires candidate approval of that revision. [OJT document contract](OJT_DOCUMENTS_PROPOSAL.md#selection-and-approval-rules)

The local Approval editor can use OpenAI Sign in with ChatGPT. Enable it explicitly on an IPv4 loopback-bound development API with a loopback web origin. Express uses a temporary loopback callback, OAuth state, PKCE and a verified OIDC nonce, issuer and audience. It keeps access tokens in the API process, scoped to the authenticated candidate. Only the installation identifier persists locally. After restarting, reconnecting or token expiry, the candidate signs in again as needed. This integration has no database schema, worker, or Gmail transport dependency. [OpenAI registration and sign-in](https://developers.openai.com/siwc/token-sharing-open-source/sign-in)

The application review transaction reads the selected posting and pinned CV before preview and before generation. Express binds confirmation to the candidate, application, version, source and serialized excerpts with a short-lived signed digest. It releases the database connection before inference. The model receives excerpt IDs and text, has no tools and can only suggest matches. Express validates those IDs and renders the draft from CV evidence. The browser holds the suggestion until the candidate chooses to use it. [OpenAI models and inference](https://developers.openai.com/siwc/token-sharing-open-source/models-and-inference)

- **Files.** Express bounds multipart size while streaming, validates type and magic bytes, and rejects unsupported content. Treat originals as quarantined until scanning and isolated parsing succeed. Apply CPU, memory, nesting, decompressed-size and time limits to parsing. Prevent external document references from opening network connections. Render letter PDFs from sanitized text and local templates. Block sends if required bytes are unreadable or a digest changes.
- **Storage identities.** Provision distinct server identities for the API and worker with Supabase Auth, using operator-controlled claims and short-lived access tokens. For each operation a bounded database routine records an expiring `storage_grants` row for that workload's Auth UID, tenant, verb, exact bucket and object key. Candidate ownership or an active worker lease is required to create the grant. Storage RLS checks that row against the authenticated workload and the complete object path. Express checks attachment membership before signing a download URL for that object. Browsers have no bucket listing or direct write privilege. Treat signed links as bearer credentials until expiry. [Supabase Storage access control](https://supabase.com/docs/guides/storage/security/access-control)
- **Listings.** Approve each adapter by platform, territory, allowed fields, redistribution/retention terms and quotas before enabling it. A provider’s general scraping capability does not establish permission to retrieve LinkedIn or JobStreet listings. Keep adapters off without source rights. Restrict outbound requests to configured hosts and validated destinations. Treat a listing's apply URL as an external candidate navigation. Never use a candidate's social credentials, cookies or browser session to discover postings. [LinkedIn User Agreement](https://www.linkedin.com/legal/user-agreement) · [JobStreet Philippines terms](https://ph.jobstreet.com/terms)
- **Generated content.** Treat listing text, CV text and mail as untrusted input. Pass delimited evidence and a bounded schema to an inference endpoint without tools, network access or send privileges. Deterministic services validate claims, required subjects and recipients before any dispatch. Render imported thread content as escaped text. Do not load tracking pixels or external HTML in the drawer. Stream private exports under the candidate’s authorization and neutralize spreadsheet formulas at the serialization boundary.

## Request and worker failure handling

| Boundary | Required behavior |
| --- | --- |
| HTTP input | Validate body, path, query and file metadata before business logic. Allowlist sorting fields, content types, redirect origins, filename extensions and export formats. Reject unknown writable fields. |
| Browser and edge | Allow the exact configured web origin, the documented methods and necessary headers. Permit credentials only for the OAuth initiation binding where needed. The callback uses a top-level redirect. Use HTTPS, CSP, HSTS, restrictive referrer policy and no caching for authenticated responses or redirects. Configure trusted proxy hops explicitly. |
| HTTP rate limit | Apply a shared Redis-backed limiter before business logic. Key coarse limits by trusted client IP, then enforce per-user and endpoint limits after authentication. Bound upload, export and OAuth independently. Return 429 with retry advice. Return 503 when protective admission cannot be enforced. Contract limits live in [SPECIFICATION.md](SPECIFICATION.md). |
| Response | Map typed service errors into the shared error envelope with a server-issued request ID. Return field names and safe validation reasons. Never return stack traces, provider payloads, database errors, tokens, message bodies or CV contents in an error. The browser displays conflicts and refetches before another edit. |
| Database jobs | Persist claim, lease, attempt count, availability time and logical job identity. Keep provider calls outside database transactions. Retry idempotent reads and computations with capped exponential backoff and jitter, respecting provider retry advice. A failed attempt stays inspectable through its safe reason. |
| Gmail dispatch | Serialize on the candidate, verify the rule and quota, and seal one intent per application before handing bytes to Gmail. An ambiguous handoff enters reconciliation. Prevent SDK, HTTP proxy and job retries from resending the message. See the [dispatch sequence and failure matrix](SYSTEM_FLOW.md). |
| Observability | Record opaque request/job IDs, operation, state transition, latency and safe reason. Monitor worker lease age, provider throttling, parse failures, permission expiry, unknown sends, and tracker latency. Exclude email addresses, tokens, callback query strings, file links and user content from logs, traces and metrics. |

## AWS operations and recovery

Serve versioned SPA assets from private S3 through CloudFront with Origin Access Control. Route API, health and OAuth callback traffic to the ALB and ECS API. Forward the required authorization/cookie/query attributes, disable API caching and apply SPA history fallback only to web routes. Use private task subnets, health-based rollouts, strict security groups, scoped workload IAM and managed TLS. Separate API tasks from worker tasks so CV parsing or provider slowness cannot exhaust HTTP capacity. The scheduler runs in worker processes and uses unique database jobs to coalesce overlapping ticks. A polling deployment requires no public Gmail webhook. [AWS CloudFront S3 origin access](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-restricting-access-to-s3.html)

Keep credentials, prompt payloads and candidate files out of images and build artifacts. Give inference only its model, read-only runtime and scoped request interface. Bound database and provider concurrency when adding workers. Roll out additive database changes before dependent services. On shutdown, stop accepting new work, drain active reads and leave leases and possible external handoffs recoverable.

Back up PostgreSQL and private Storage objects independently and retain access to the applicable KMS keys. Keep protected restore copies of private objects in an independently access-controlled, encrypted backup location. Restore to an isolated environment with outbound transport disabled. Verify attachment digests and tenant isolation. Compare the rollback interval against Gmail Sent before enabling dispatch. A restored DB may lack both an intent and its RFC Message-ID for a real outbound message. Keep affected candidates paused until sent evidence is reconstructed or ambiguity is recorded and blocked. Proposed recovery targets are a 24-hour maximum loss window for recoverable artifacts and an 8-hour restore drill. [Supabase backup coverage](https://supabase.com/docs/guides/platform/backups)

Honor a verified candidate deletion request through a documented operator procedure. Stop jobs and revoke mail access, purge profile-owned rows and private objects, account for retention-limited backups, and disclose the backup expiry window to the requester. Set and verify the production retention schedule before launch, including deletion of expired backups and orphaned files. The Gmail account remains under the candidate's control.
