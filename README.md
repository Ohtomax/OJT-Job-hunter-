# OJT Job Hunter

OJT Job Hunter helps a candidate apply to jobs and internships and keep track of what each employer needs next. It matches listings from authorized feeds against the candidate’s rules, drafts applications from evidence in a versioned CV, sends eligible applications through the candidate’s Gmail account, and brings recruiter replies back to an Excel-style tracker.

Each company and role gets one application record per candidate, even when several boards list it. From that row, the candidate can inspect the original listing, the exact material sent, the Gmail conversation, and outstanding documents. A portal-only listing gets a copy-ready application packet for the candidate to submit. The tracker can export its filtered rows to CSV or XLSX.

OJT Documents stores ten categories of internship forms privately. Choose **Template** for a blank copy or **Submission document** for a file ready to attach. In **Approval**, check the posting requirement and suggested file, choose a replacement when needed, save the draft, then select **Approve and queue**. Gmail uses the exact files in the approved revision. [OJT document contract](docs/OJT_DOCUMENTS_PROPOSAL.md)

## Automated discovery roadmap

**Dashboard** brings together job matches, projects, client leads and source activity. Job discovery runs on the Mac while the launcher is running. Enable selected sources, set your rules and activate a CV to start scheduled matching.

| Module | Discovery coverage | Review and tracking | Candidate action |
| --- | --- | --- | --- |
| Job Hunter | [LinkedIn and JobStreet PH page scans](docs/LOCAL_WORKSPACE.md#part-time-web-developer-scans), employer boards, AI web searches and [job alerts](docs/LOCAL_WORKSPACE.md#linkedin-and-jobstreet-job-alerts) | CV-backed drafts, reviewed OJT attachments, tracker and copy-ready portal applications | Enable boards, set rules and review applications |
| Freelancer Hunter | [Opt-in web development scans](docs/LOCAL_WORKSPACE.md#freelance-page-setup) and synthetic newsletters | Website project filters, editable proposals and bid tracking | Submit bids and record outcomes |
| Facebook Client Hunter | [Authorized public group pages](docs/LOCAL_WORKSPACE.md#freelance-page-setup) (live coverage unverified) and simulated notices | English, Filipino and Taglish website request matching, editable replies and follow-ups | Send permitted replies and record contacts |

The [example listings](worker/src/adapters/fixture-feeds.ts) are synthetic. The two public part-time web developer scans have separate permission controls in **Job sources**. On macOS, run `npm run job-alerts:prepare` to prepare two opt-in rules for Gmail delivered to Apple Mail. Follow the [setup guide](docs/LOCAL_WORKSPACE.md#linkedin-and-jobstreet-job-alerts) before enabling them. The app also accepts [licensed JSON feeds](worker/src/adapters/licensed-json-feed.ts). Check the [per-source readiness table](docs/LOCAL_WORKSPACE.md#discovery-readiness) for tested coverage.

Start with the [development sequence and acceptance criteria](docs/TASKS.md#automated-discovery-roadmap). [Source choices and limits](docs/AUTOMATION_ENGINE.md#source-selection) explain when the worker can use an API, Cheerio, Playwright or a local notification.

### Automation Center

For one public LinkedIn or JobStreet PH posting, [set up the local Chrome assistant](docs/LOCAL_WORKSPACE.md#selected-job-in-chrome). Choose which CV excerpts to share, review the proposed letter and submit the application yourself.

Open **Dashboard → Automation Center** in the local web app to see active discovery workers, recent activity and each source's last check. Choose **Background** for headless Playwright scans or **Visible** to watch a separate browser window on your Mac. **Assisted** opens the Browser test board’s simulated application form on request. The IDE can stay closed as long as the launcher keeps running.

The [controls](docs/SPECIFICATION.md#automation-center) distinguish pausing discovery from stopping a single run. Browser visibility applies to Playwright only. API reads, HTML parsing and notification intake appear in activity without opening windows.

## Local workspace

The local launcher runs one workspace on your PC. Open `http://127.0.0.1:3000` to go straight to the workspace without an app account or password. The API, workers, database and private file storage run on the same PC. Background discovery needs the computer awake and the services running. You can close the browser tab.

The browser can use the tracker, document library, draft review, portal queue and exports without a Gmail or ChatGPT connection. Live discovery needs an authorized listing source and internet access. Sending applications and reading tracked replies require an explicitly connected Gmail mailbox. Individual ChatGPT cover letter suggestions require confirmation of each application's excerpts.

For [AI job search](docs/LOCAL_WORKSPACE.md#ai-job-search), start the local workspace with ChatGPT enabled and open **Job Hunter → AI job search**. Preview your public criteria and select résumé evidence for a single search or a bounded hourly run. Web links stay separate from independently verified jobs. Review applications by default. Automatic email requires a separate opt-in, and portal submission stays manual.

For [automatic freelance analysis](docs/LOCAL_WORKSPACE.md#chatgpt-plus-for-freelance-opportunities), start with `CHATGPT_PLUS_LOCAL=1 npm run local:start`. Connect ChatGPT and choose the skills and request cap in each hunter you want to use. ChatGPT assesses eligible public page matches and suggests a proposal or reply. You decide whether to use, save or send it.

## Specification index

| File | Consult it for |
| --- | --- |
| [Architecture](docs/ARCHITECTURE.md) | Local process boundaries, service startup, credentials and recovery |
| [Product and API specification](docs/SPECIFICATION.md) | Candidate behavior, requests and responses, limits and acceptance cases |
| [Data schema](docs/DATA_SCHEMA.md) | PostgreSQL keys, workspace ownership, RLS and file storage |
| [System flows](docs/SYSTEM_FLOW.md) | Candidate workflows, worker retries and Gmail reconciliation |
| [Automation engine](docs/AUTOMATION_ENGINE.md) | Source registry, acquisition, scheduling, limits and evidence |
| [Client Hunter design](docs/CLIENT_HUNTER_PROPOSAL.md) | Freelancer and Facebook filters, drafts, bid and client tracking |
| [Local operations](docs/LOCAL_WORKSPACE.md) | Setup, recovery and per-source readiness |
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
