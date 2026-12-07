# OJT Job Hunter

OJT Job Hunter helps a candidate apply to jobs and internships and keep track of what each employer needs next. It matches listings from authorized feeds against the candidate’s rules, drafts applications from evidence in a versioned CV, sends eligible applications through the candidate’s Gmail account, and brings recruiter replies back to an Excel-style tracker.

Each company and role gets one application record per candidate, even when several boards list it. From that row, the candidate can inspect the original listing, the exact material sent, the Gmail conversation, and outstanding documents. A portal-only listing gets a copy-ready application packet for the candidate to submit. The tracker can export its filtered rows to CSV or XLSX.

OJT Documents stores ten categories of internship forms privately. Choose **Template** for a blank copy or **Submission document** for a file ready to attach. In **Approval**, check the posting requirement and suggested file, choose a replacement when needed, save the draft, then select **Approve and queue**. Gmail uses the exact files in the approved revision. [OJT document contract](docs/OJT_DOCUMENTS_PROPOSAL.md)

## Specification index

| File | Consult it for |
| --- | --- |
| [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) | Service boundaries, repository layout, session handling, AWS topology and operations |
| [docs/SPECIFICATION.md](docs/SPECIFICATION.md) | Candidate-facing behavior, HTTP requests and responses, limits and acceptance cases |
| [docs/DATA_SCHEMA.md](docs/DATA_SCHEMA.md) | PostgreSQL keys, constraints, ownership, RLS, Storage and transactional guarantees |
| [docs/SYSTEM_FLOW.md](docs/SYSTEM_FLOW.md) | End-to-end journeys, state transitions, worker retries and Gmail reconciliation |
| [docs/TASKS.md](docs/TASKS.md) | Ordered implementation checklist with a testable definition of done for each task |

Changes to an endpoint, data invariant or workflow must update its owning specification and affected acceptance tasks together, before the behavior ships.

## Technology and ownership

| Responsibility | Baseline |
| --- | --- |
| Candidate interface | React, Vite, TypeScript, React Router, TanStack Query. The grid queries the server for sorting, filtering and pagination. |
| HTTP API and workers | Node.js, Express, TypeScript and Zod. PostgreSQL stores background work and dispatch decisions. Redis-compatible storage shares HTTP rate limits across API replicas. |
| Identity, records and files | Supabase Auth, PostgreSQL with RLS, private Supabase Storage for CVs, generated cover letters and OJT documents |
| External integrations | Authorized listing feeds, a private model inference endpoint for tailoring and reply extraction, and the Gmail API using the candidate’s separate Google consent |
| Hosting and operations | AWS S3 and CloudFront for the web app, ALB and ECS Fargate for API and workers, KMS, Secrets Manager, CloudWatch and ElastiCache |

## Local workspace

1. Use Node.js 24 LTS (24.12 or later), npm 11.6.2 or later within npm 11, and Git. If you use a Node version manager that supports `.nvmrc`, run `nvm use`. From the repository root, run `npm ci` using the committed lockfile, then `npm test` to verify the setup with synthetic values.
2. For development integration, prepare an isolated Supabase development project with email/password sign-in, confirmed emails, an asymmetric signing key, and the local web origin and recovery redirect on its allowlist. Use a local Redis-compatible instance. Keep development and production projects, mailboxes, OAuth clients, secrets and buckets separate.
3. Manually copy the placeholder examples to `client/.env.local`, `server/.env` and `worker/.env` and fill in the development values. Use separate PostgreSQL logins for each runtime and a migration login only for the schema step. Set `DATABASE_CA_FILE` to the trusted project CA file, with relative paths resolved from the directory where you run the check.

Validate the files locally from the repository root. The checks report missing or invalid variable names without printing values.

```sh
node --env-file=client/.env.local scripts/check-config.mjs client
node --env-file=server/.env scripts/check-config.mjs server
node --env-file=worker/.env scripts/check-config.mjs worker
```

For a shell with the selected workspace variables already set, run `npm run config:check -- client`, substituting `server`, `worker` or `migration` as needed. The check verifies local configuration. Use the API’s planned `GET /health/ready` probe to check database connectivity after it is implemented.

### Development database setup

The checked-in [Supabase migrations](supabase/migrations/) contain the Phase 0 schema, role grants, RLS and private Storage bucket. As the operator, review the target project and apply the migrations to an isolated Supabase development instance. The Storage migration requires the operation-aware helpers from the Supabase Storage version serving that project. Provision separate runtime logins with the applicable `ojt_*` capabilities and separate Storage Auth users with operator-managed `app_metadata.ojt_storage_role` values of `api` or `worker`. Keep every private application schema outside the Data API allowlist.

The API database login needs `ojt_api` for candidate routes and the bounded `ojt_oauth` capability for consent and disconnect. In sandbox or production, set the Google web client and KMS values manually. The Google redirect URI must be the exact API origin plus `/api/v1/gmail/callback`.

### Planned development startup

Start the Phase 1 profile API with `npm run dev:api` after applying the migrations and loading the `server/.env` values into the shell manually. Use `npm run dev:web` for the candidate sign-in page. Register `http://localhost:5173/auth/callback` as a permitted Supabase Auth redirect. Confirmation and recovery emails can include the Supabase email verification code for candidates who open the email in another tab or device.

For CV processing, run `npm run dev:worker` with `WORKER_CAPABILITY=parse_cv`, an `ojt_cv` database login, the worker Storage identity, and ClamAV with a current signature database. Set `CLAMSCAN_PATH` if `clamscan` is outside PATH. Run a separate worker with `WORKER_CAPABILITY=storage_maintenance` and the `ojt_storage_maintenance` database capability to recover expired upload reservations.

For OJT document checks, manually apply the checked-in OJT document migrations in order to the intended Supabase database. Run `npm run dev:worker` with `WORKER_CAPABILITY=check_document`, an `ojt_document_check` database login, the worker Storage identity, and ClamAV. The Storage maintenance worker recovers expired reservations for both CVs and OJT documents.

Discovery uses `WORKER_CAPABILITY=discovery` and the `ojt_discovery` database capability. With `INTEGRATION_MODE=fixture`, it reads synthetic LinkedIn and JobStreet pages. For an authorized JSON feed, configure `DISCOVERY_PROVIDER_SECRET_REF`, `AWS_REGION`, and the shared `REDIS_URL` manually. The secret's `adapters` entries specify `id`, `platform`, `endpoint`, `allowed_origin`, `authorization_record`, `rate_key`, `requests_per_minute`, and optional `authorization_until` and `bearer_token`. Each feed returns `listings` and a nullable `next_cursor`.

Dispatch uses `WORKER_CAPABILITY=dispatch` and the `ojt_dispatch` database capability. The fixture transport simulates Gmail acceptance for `.test` recipients. Sandbox mode uses the manually configured OAuth client and KMS key, and matches each recipient against `TEST_RECIPIENT_ALLOWLIST` before requesting a Gmail access token. The worker sends the verified MIME message through Gmail and records its message and thread IDs. [Gmail message sending](https://developers.google.com/workspace/gmail/api/guides/sending)

Run the recovery worker with `WORKER_CAPABILITY=reconcile` and an `ojt_reconcile` database login. It finds expired handoffs and checks Sent in the mailbox used for the original attempt. A unique match must have the sealed sender, recipient, subject, body, and attachment digests before the tracker records the Gmail receipt. [Gmail Sent search](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/list)

Run `WORKER_CAPABILITY=poll_thread` with an `ojt_mail_poll` database login to synchronize accepted Gmail threads in their original mailbox. Polling keeps the last successful thread time and observed conversation when Gmail access is unavailable. [Gmail thread retrieval](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.threads/get)

Run `WORKER_CAPABILITY=extract_reply` with an `ojt_reply` database login. The private model endpoint receives `extract_reply_v1` with the current reply text and returns a proposed decision and actions with exact evidence quotes. The worker verifies the quotes and resolves unambiguous dates before changing the tracker.

1. After the corresponding services are implemented, start `npm run dev:api`, `npm run dev:worker` and `npm run dev:web` in separate terminals. Open `http://localhost:5173`. The API listens on port 3000 by default. Check `GET /health/ready`, create and confirm a development account, upload a sample CV, activate the parsed version and create an approval-queue rule. A fixture listing should then appear in the tracker. Stop each process with Ctrl+C.
2. For a live integration test, select the sandbox integration profile, register the exact Express callback URL in a separate Google Cloud OAuth web client, enable the Gmail API and add the test account to the OAuth consent configuration. Supply an authorized feed, private inference endpoint, development KMS key and test mailbox. The sandbox transport restricts recipients to the explicit test allowlist. Use a controlled recipient and confirm the same message/thread identifiers in Gmail and in the tracker.

The planned `npm run db:migrate` command is an operator entry point for the same development migrations.

### Environment inputs

To use **Draft with ChatGPT Plus** on your PC, manually set `CHATGPT_PLUS_LOCAL=1` for the API, keep `WEB_ORIGIN` on `localhost` or `127.0.0.1`, and set the browser's `VITE_API_BASE_URL` to `http://127.0.0.1:3000/api/v1` (adjust the port if needed). Restart the API and web app. In **Approval**, open a matched application, select its posting, connect your ChatGPT account, and review the excerpts before generating. Use the suggestion in the editor and save a revision before a separate Gmail approval. You can reconnect after restarting the API or when the session expires. An eligible ChatGPT plan and internet access are required. [OpenAI Sign in with ChatGPT](https://developers.openai.com/cookbook/articles/sign-in-with-chatgpt)

The variable names below are the environment contract. A value with a `VITE_` prefix is public in the browser bundle. Keep credentials out of version control, build output and request logs.

| Location | Variable | Purpose |
| --- | --- | --- |
| Client | `VITE_API_BASE_URL` | Local API base including `/api/v1`, e.g. `http://localhost:3000/api/v1`. Production can use the same-origin relative path. |
| Client | `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` | Public development project URL and publishable key for Supabase Auth |
| API | `PORT`, `WEB_ORIGIN`, `API_PUBLIC_ORIGIN` | API port, exact allowed frontend origin, canonical external API origin. Local values use ports 3000, 5173 and 3000 respectively. |
| API | `SUPABASE_JWT_AUDIENCE` | Expected user-token audience, `authenticated`. Derive the trusted issuer and JWKS URL from the configured project URL. |
| API and worker | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `STORAGE_IDENTITY_SECRET_REF` | Supabase project and Secrets Manager reference for the component’s server-only Storage identity. The secret contains `email` and `password` fields. Configure `AWS_REGION` for the reference and use separate API and worker identities. |
| API and worker | `DATABASE_URL` | Separate least-privilege PostgreSQL login for each process. Require TLS with full verification. |
| API, worker and schema bootstrap | `DATABASE_CA_FILE` | Trusted PostgreSQL CA path |
| Schema bootstrap only | `MIGRATION_DATABASE_URL` | Privileged development migration connection. Exclude from API and worker environments. |
| API | `REDIS_URL` | Shared HTTP rate-limit store. Require authenticated TLS in deployed environments. |
| API | `TRUST_PROXY_CIDRS` | Optional comma-separated CIDR ranges for trusted proxy hops. Leave unset for direct local access. |
| API and Gmail worker | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Confidential web OAuth client. Local callback is `http://localhost:3000/api/v1/gmail/callback`. |
| API and authorized worker | `AWS_REGION`, `OAUTH_KMS_KEY_ARN` | Regional key for OAuth envelope encryption. Use the AWS credential chain and task IAM roles. |
| Worker | `DISCOVERY_PROVIDER_SECRET_REF`, `MODEL_ENDPOINT` | Secret reference for enabled feed adapters and private model inference address. Use IAM or workload credentials for inference. |
| Worker | `WORKER_CAPABILITY` | Run `tailoring` with a database login assigned `ojt_tailoring` to generate drafts and required letter PDFs. The fixture profile supplies its model output locally. |
| API and worker | `INTEGRATION_MODE`, `TEST_RECIPIENT_ALLOWLIST` | `fixture` uses deterministic adapters. `sandbox` uses test credentials and a comma-separated list of allowed email addresses. `production` uses approved providers and normal per-rule controls. |

The fixture profile requires the Supabase, database, Storage and Redis setup. Synthetic discovery, inference and Gmail adapters supply their own fixtures, so their live credentials are optional in that profile. In hosted environments, inject secret values through Secrets Manager and restrict access by workload. No Supabase database password, Google client secret, refresh token or KMS credential belongs in the browser.

The tailoring worker posts `tailor_application_v1` and labelled evidence to `MODEL_ENDPOINT` over HTTPS, signed with its AWS workload identity for `execute-api`. The private endpoint returns `model_version`, `mappings` with requirement and CV evidence IDs, and `answers` with question IDs, CV evidence IDs and exact quotations. The worker validates the references and constructs the final text locally. Use a private IAM-authorized route, run inference without tools or outbound network access, and disable retention of request and response bodies. [AWS guidance for private API authorization](https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-control-access-using-iam-policies-to-invoke-api.html)
