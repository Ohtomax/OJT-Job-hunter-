# OJT Job Hunter

OJT Job Hunter helps a candidate apply to jobs and internships and keep track of what each employer needs next. It matches listings from authorized feeds against the candidate’s rules, drafts applications from evidence in a versioned CV, sends eligible applications through the candidate’s Gmail account, and brings recruiter replies back to an Excel-style tracker.

Each company and role gets one application record per candidate, even when several boards list it. From that row, the candidate can inspect the original listing, the exact material sent, the Gmail conversation, and outstanding documents. A portal-only listing gets a copy-ready application packet for the candidate to submit. The tracker can export its filtered rows to CSV or XLSX.

**Project status — specification review.** The repository contains the design baseline. The directories, commands, credentials and cloud resources described below are the contract for future implementation. Approval is required before scaffolding, database setup or Phase 1 implementation begins.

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
| Identity, records and files | Supabase Auth, PostgreSQL with RLS, private Supabase Storage for CVs and generated cover letters |
| External integrations | Authorized listing feeds, a private model inference endpoint for tailoring and reply extraction, and the Gmail API using the candidate’s separate Google consent |
| Hosting and operations | AWS S3 and CloudFront for the web app, ALB and ECS Fargate for API and workers, KMS, Secrets Manager, CloudWatch and ElastiCache |

## Local environment after approval

1. Use a supported Node.js LTS release, npm, Git and a local Redis-compatible instance. Phase 0 pins the runtime and lockfile. Create an isolated Supabase development project with email/password sign-in, confirmed emails, an asymmetric signing key, and the local web origin and recovery redirect on its allowlist.
2. Create `client/.env.local`, `server/.env` and `worker/.env` from the variables below in the future scaffold. Use a migration login only for the schema step. Copy the provider’s PostgreSQL connection information for each runtime role and install the project CA used for hostname and certificate verification. Keep development and production projects, mailboxes, OAuth clients, secrets and buckets separate.
3. From the future repository root, run `npm ci` and then `npm run db:migrate` against the development project. The Phase 0 bootstrap applies the reviewed schema, RLS/grants and private bucket policies, and provisions restricted runtime identities. Review the target project reference before the migration. Local fixture mode exercises discovery, model calls and Gmail outcomes with synthetic records.
4. Start `npm run dev:api`, `npm run dev:worker` and `npm run dev:web` in separate terminals. Open `http://localhost:5173`. The API listens on port 3000 by default. Check `GET /health/ready`, create and confirm a development account, upload a sample CV, activate the parsed version and create an approval-queue rule. A fixture listing should then appear in the tracker. Stop each process with Ctrl+C.
5. For a live integration test, select the sandbox integration profile, register the exact Express callback URL in a separate Google Cloud OAuth web client, enable the Gmail API and add the test account to the OAuth consent configuration. Supply an authorized feed, private inference endpoint, development KMS key and test mailbox. The sandbox transport restricts recipients to the explicit test allowlist. Use a controlled recipient and confirm the same message/thread identifiers in Gmail and in the tracker.

### Environment inputs

The variable names below are the interface for the future scaffold. A value with a `VITE_` prefix is public in the browser bundle. Keep credentials out of version control, build output and request logs.

| Location | Variable | Purpose |
| --- | --- | --- |
| Client | `VITE_API_BASE_URL` | Local API base including `/api/v1`, e.g. `http://localhost:3000/api/v1`. Production can use the same-origin relative path. |
| Client | `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY` | Public development project URL and publishable key for Supabase Auth |
| API | `PORT`, `WEB_ORIGIN`, `API_PUBLIC_ORIGIN` | API port, exact allowed frontend origin, canonical external API origin. Local values use ports 3000, 5173 and 3000 respectively. |
| API | `SUPABASE_JWT_AUDIENCE` | Expected user-token audience, `authenticated`. Derive the trusted issuer and JWKS URL from the configured project URL. |
| API and worker | `SUPABASE_URL`, `SUPABASE_PUBLISHABLE_KEY`, `STORAGE_IDENTITY_SECRET_REF` | Project and reference to the component’s server-only Storage identity credentials. Use separate identities and bucket policies as specified in the architecture. |
| API and worker | `DATABASE_URL`, `DATABASE_CA_FILE` | Separate least-privilege PostgreSQL login for each process and provider CA path. Require TLS with full verification. |
| Schema bootstrap only | `MIGRATION_DATABASE_URL` | Privileged development migration connection. Exclude from API and worker environments. |
| API | `REDIS_URL` | Shared HTTP rate-limit store. Require authenticated TLS in deployed environments. |
| API and Gmail worker | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI` | Confidential web OAuth client. Local callback is `http://localhost:3000/api/v1/gmail/callback`. |
| API and authorized worker | `AWS_REGION`, `OAUTH_KMS_KEY_ARN` | Regional key for OAuth envelope encryption. Use the AWS credential chain and task IAM roles. |
| Worker | `DISCOVERY_PROVIDER_SECRET_REF`, `MODEL_ENDPOINT` | Secret reference for enabled feed adapters and private model inference address. Use IAM or workload credentials for inference. |
| API and worker | `INTEGRATION_MODE`, `TEST_RECIPIENT_ALLOWLIST` | `fixture` uses deterministic adapters; `sandbox` uses test credentials and an explicit recipient allowlist; `production` uses approved providers and normal per-rule controls. |

The fixture profile requires the Supabase, database, Storage and Redis setup. Synthetic discovery, inference and Gmail adapters supply their own fixtures, so their live credentials are optional in that profile. In hosted environments, inject secret values through Secrets Manager and restrict access by workload. No Supabase database password, Google client secret, refresh token or KMS credential belongs in the browser.
