# OJT Job Hunter

OJT Job Hunter helps a candidate apply to jobs and internships and keep track of what each employer needs next. It matches listings from authorized feeds against the candidate’s rules, drafts applications from evidence in a versioned CV, sends eligible applications through the candidate’s Gmail account, and brings recruiter replies back to an Excel-style tracker.

Each company and role gets one application record per candidate, even when several boards list it. From that row, the candidate can inspect the original listing, the exact material sent, the Gmail conversation, and outstanding documents. A portal-only listing gets a copy-ready application packet for the candidate to submit. The tracker can export its filtered rows to CSV or XLSX.

OJT Documents stores ten categories of internship forms privately. Choose **Template** for a blank copy or **Submission document** for a file ready to attach. In **Approval**, check the posting requirement and suggested file, choose a replacement when needed, save the draft, then select **Approve and queue**. Gmail uses the exact files in the approved revision. [OJT document contract](docs/OJT_DOCUMENTS_PROPOSAL.md)

## Automated discovery roadmap

**Proposed on 15 December 2026. Implementation awaits approval.** The goal is one local dashboard that finds opportunities after initial setup, without daily searches, copying links or pasting posts. The first milestone adds source controls and health indicators. The next connects selected employer boards to the existing job tracker.

| Module | Available today | Proposed automation | Candidate action |
| --- | --- | --- | --- |
| Job Hunter | Scheduled matching, CV evidence, drafts, tracker, reviewed or eligible automatic email and manual portal queue | Read configured Lever and Greenhouse boards, permitted career pages and usable LinkedIn and JobStreet alerts. Assist with supported forms. | Set rules, review uncertain answers and submit portal forms |
| Freelancer Hunter | Design only | Extract website projects from delivered newsletters, filter by skills and budget, prepare proposals and track bids | Submit bids on Freelancer and record outcomes |
| Facebook Client Hunter | Design only | Identify website requests in permitted group notifications, rank English, Filipino and Taglish leads and draft replies | Decide whether to contact, send personal messages and record outcomes |

**The default LinkedIn and JobStreet entries are [test listings](worker/src/adapters/fixture-feeds.ts).** The current worker also accepts a configured [licensed JSON feed](worker/src/adapters/licensed-json-feed.ts). No live platform coverage comes with installation. The proposed employer integrations cover selected companies. Alert coverage depends on what the platform delivers. A missing alert cannot establish that no jobs or clients exist.

Start with the [development sequence and acceptance criteria](docs/TASKS.md#automated-discovery-roadmap). [Source choices and limits](docs/AUTOMATION_ENGINE.md#source-selection) explain when the worker can use an API, Cheerio, Playwright or a local notification.

### Proposed Automation Center

Open **Dashboard → Automation Center** in the local web app to see active discovery workers, recent activity and each source's last check. Choose **Background** for quiet Playwright scans or **Visible** to watch a separate browser window on your Mac. **Assisted** opens a supported application form for review on request. The IDE can stay closed as long as the launcher keeps running.

The [controls](docs/SPECIFICATION.md#automation-center) distinguish pausing discovery from stopping a single run. Browser visibility applies to Playwright only. API reads, HTML parsing and notification intake appear in activity without opening windows.

## Local workspace

The local launcher runs one workspace on your PC. Open `http://127.0.0.1:3000` to go straight to the workspace without an app account or password. The API, workers, database and private file storage run on the same PC. Background discovery needs the computer awake and the services running. You can close the browser tab.

The browser can use the tracker, document library, draft review, portal queue and exports without a Gmail or ChatGPT connection. Live discovery needs an authorized listing source and internet access. Sending applications and reading tracked replies require an explicitly connected Gmail mailbox. The optional ChatGPT draft suggestion requires a separate ChatGPT connection and confirmation of the excerpts it will send.

## Specification index

| File | Consult it for |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | Local process boundaries, service startup, credentials and recovery |
| [Product and API specification](docs/SPECIFICATION.md) | Candidate behavior, requests and responses, limits and acceptance cases |
| [Data schema](docs/DATA_SCHEMA.md) | PostgreSQL keys, workspace ownership, RLS and file storage |
| [System flows](docs/SYSTEM_FLOW.md) | Candidate workflows, worker retries and Gmail reconciliation |
| [Automation engine](docs/AUTOMATION_ENGINE.md) | Proposed source registry, acquisition, scheduling, limits and evidence |
| [Client Hunter proposal](docs/CLIENT_HUNTER_PROPOSAL.md) | Proposed Freelancer and Facebook filters, drafts, bid and client tracking |
| [Local operations](docs/LOCAL_WORKSPACE.md) | Current setup, recovery and proposed source diagnostics |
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
