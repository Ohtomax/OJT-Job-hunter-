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

## Run locally

Install Node.js 24.12 or later in the Node 24 series, npm 11.6.2 or later in the npm 11 series, and a local Docker Engine with Docker Compose v2. Start Docker, then run from the repository root.

```sh
npm ci
npm run local:start
```

Open **http://127.0.0.1:3000** when the launcher reports readiness. The workspace opens directly. The default configuration uses synthetic listings, simulated delivery and replies, and local CV and document processing. It requires no `.env` file, hosted account, provider credentials, or app sign-in. The first setup downloads npm dependencies and Docker images.

Press **Ctrl+C** to stop the API, workers and local services. PostgreSQL and private Storage use persistent Docker volumes. Redis handles request limits and ClamAV checks files in an isolated container. The launcher publishes database, Storage and Redis ports on IPv4 loopback.

Use the [local operations guide](docs/LOCAL_WORKSPACE.md) for troubleshooting, backups, restore, erasure, verification and optional provider settings.
