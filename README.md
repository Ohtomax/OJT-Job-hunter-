# OJT Job Hunter

OJT Job Hunter helps a candidate apply to jobs and internships and keep track of what each employer needs next. It matches listings from authorized feeds against the candidate’s rules, drafts applications from evidence in a versioned CV, sends eligible applications through the candidate’s Gmail account, and brings recruiter replies back to an Excel-style tracker.

Each company and role gets one application record per candidate, even when several boards list it. From that row, the candidate can inspect the original listing, the exact material sent, the Gmail conversation, and outstanding documents. A portal-only listing gets a copy-ready application packet for the candidate to submit. The tracker can export its filtered rows to CSV or XLSX.

OJT Documents stores ten categories of internship forms privately. Choose **Template** for a blank copy or **Submission document** for a file ready to attach. In **Approval**, check the posting requirement and suggested file, choose a replacement when needed, save the draft, then select **Approve and queue**. Gmail uses the exact files in the approved revision. [OJT document contract](docs/OJT_DOCUMENTS_PROPOSAL.md)

## Local workspace

The approved target is one workspace on your PC. Open `http://127.0.0.1:3000` to go straight to the workspace without an app account or password. The API, workers, database, and private file storage run on the same PC. The workspace is available while the local services are running.

The browser can use the tracker, document library, draft review, portal queue and exports without a Gmail or ChatGPT connection. Live discovery needs an authorized listing source and internet access. Sending applications and reading tracked replies require an explicitly connected Gmail mailbox. The optional ChatGPT draft suggestion requires a separate ChatGPT connection and confirmation of the excerpts it will send.

The [local conversion](docs/TASKS.md#phase-4--local-workspace-conversion-and-acceptance) is pending implementation. The current application still uses its original app sign-in flow.

## Specification index

| File | Consult it for |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | Local process boundaries, service startup, credentials and recovery |
| [Product and API specification](docs/SPECIFICATION.md) | Candidate behavior, requests and responses, limits and acceptance cases |
| [Data schema](docs/DATA_SCHEMA.md) | PostgreSQL keys, workspace ownership, RLS and file storage |
| [System flows](docs/SYSTEM_FLOW.md) | Candidate workflows, worker retries and Gmail reconciliation |
| [Implementation roadmap](docs/TASKS.md) | Task order and acceptance criteria |

Changes to an endpoint, data invariant or workflow must update its owning specification and affected acceptance tasks together, before the behavior ships.

## Planned local setup

| Component | Runs on the PC |
| --- | --- |
| Web and API | React, Vite and TypeScript. Express serves the built app and the API from the same loopback address. |
| Data and files | Local Supabase PostgreSQL and private Supabase Storage with persistent volumes for the database and files. |
| Background processing | Local Node.js worker, Redis for request limits and ClamAV for file inspection. |
| Drafting and classification | Evidence-based local processing with an optional local model endpoint. The ChatGPT suggestion is a separate, explicit integration. |

The planned launch command is `npm run local:start`. Install project dependencies with Node.js 24.12 or later in the Node 24 series, npm 11.6.2 or later in the npm 11 series, and `npm ci` from the repository root. The launcher will check the local configuration, bring up the dependencies, apply local migrations, start the worker and report the browser address. Stop it with `Ctrl+C`. Workspace data remains on disk across restarts. The launcher and verified setup steps are part of the [implementation roadmap](docs/TASKS.md#phase-4--local-workspace-conversion-and-acceptance).

Use the default synthetic providers with a disposable workspace to exercise the complete workflow without external traffic after setup. For real email, configure the Google OAuth client manually and register the exact local callback documented in the [architecture](docs/ARCHITECTURE.md#gmail-authorization-and-mail-access). Keep local files, backups and credentials protected by your PC account permissions. Anyone with access to the running workspace on that PC can open it.
