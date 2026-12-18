# Phase 2 — From job discovery to application preparation

## Decision and audit · 18 December 2026

The owner requested the six steps in the Phase 2 recommendation and approved opt-in preparation and Chrome handoff for current recommendations. Continue the [discovery plan](PHASE_1_JOB_DISCOVERY.md) and keep live verification separate from implementation. Treat launch permission, access to accounts, permission to share CV evidence and submission consent as separate decisions.

The last working service reported LinkedIn layout failure, JobStreet access refusal, zero alert deliveries, disconnected ChatGPT, two approval rules and fixture Gmail. On resumption Docker Desktop was paused. After the engine resumed the local readiness check still returned 503. The active engine showed no existing containers, images or volumes and the other context was unreachable. The owner confirmed that Docker had been deleted and approved a fresh local start using the standard launcher in Gmail fixture mode. No backup was restored. The earlier suspensions remain relevant to any new source setup. Both compiled Mail scripts were present and Mail was closed. No active rule, genuine alert, accessible job or platform submission has been verified.

## Sequence and acceptance

1. Restore observability and improve discovery. Use the registered fixed public readers only within their existing scope. Preserve suspensions across restarts. Accept authenticated Gmail job notifications through the existing Apple Mail rules, with exact sender, canonical individual link and bounded extraction. Improve support for plain text and digests where HTML lacks a usable job. Never follow redirects, associate different jobs, or retain unrelated mail. Surface setup and actual intake status even without ChatGPT.
2. Keep hourly AI planning and early local matching. A failed optional employer web search with missing citations or no completed search should leave board assessments running and record a visible warning. Never proceed on lost consent, rate limits, invalid evidence, changed settings or a disconnected provider.
3. Offer an unchecked option to prepare local cover letters during discovery. Only a current qualified direct board posting at or above the rule and 70% floor with a supported AI recommendation can qualify. Reuse the approved CV excerpts and existing validated assessment matches. No additional external call or personal details in public queries. Provide letters for review with the exact posting and expire them on invalidation. Ordinary discovery, email previews and web leads cannot create application records.
4. Allow explicit release of one prepared letter to the existing ten-minute, exact-job Chrome assistant. Keep its selected-tab permissions, empty non-autosaving field constraint and manual final steps. Stop for barriers, unsupported questions and uploads. Neither platform currently has a verified applicant submission interface. No automatic browser submission until independently supported and live discovery proven.
5. Surface licensed-feed, rule and Gmail readiness before users start the separate email flow. Keep explicit employer instructions, evidence checks, bounded consent, caps, duplicate protection, reconciliation and Tracker. Verify supported automatic delivery using fixtures. Never change rule modes, start real sending or infer a recipient from discovery.
6. Run isolated migrations, SQL, server, worker, browser, extension, security, type and build checks. Record evidence in [TASKS](TASKS.md). Recheck actual source status separately. Keep blocked and unverified channels open through live proof.

## Contract

    Gmail → authorized Mail rule → verified alert → incomplete or provisional lead
    public scan → current qualified match → consented AI evidence → optional local letter → selected tab
    licensed feed → separate approved email run → confirmed delivery or hold → Tracker

Use the existing local API, candidate transaction, discovery decision view, assessment JSON, Chrome assistant and job search UI. Keep no additional CV file, mailbox content or copy of the candidate's name in discovery storage. Bind preparation to the exact assessment, source, rule and CV. Refuse stale results. No extra service, new OAuth scope, arbitrary navigation or credentials. No changes to Freelancer, Facebook or OJT. Any broader Gmail access or platform control requires a separate architecture and access decision.

## Empty search recovery

The first web search stopped before checking local jobs when a completed response contained no usable assistant text. The owner approved recovery limited to Automatic discovery. First reproduce the failure with synthetic completed responses. Then distinguish the parser's empty-text reason inside the optional search step, reuse hourly scheduling and surface the skipped round in Search history. Verify the next round, local assessment, stop conditions and browser messaging. Keep manual search, previews, delivery, sources and data sharing unchanged.

## Verification and readiness

On 18 December 2026 the implementation through `5b0dc69` passed 129 selected tests with no skips. Isolated PostgreSQL accepted all 56 migrations and the discovery controls, retention and board suspension SQL suites. TypeScript checks and the domain, API, worker and client builds passed. No lint script is configured. Tests included two board readers, Mail digests, a simulated AI provider, stale approvals, the unpacked Chrome popup, portal safeguards, simulated Gmail attachments, reconciliation, Tracker and dashboard performance. The first dashboard page measured 80.9 ms at p95 with 10,000 applications and 10,000 leads in the test database.

The standard local launcher started all six supporting containers on a fresh workspace. Liveness, readiness, Storage, Auth, Redis and ClamAV responded. Read-only browser checks rendered AI job search, Rules, Job sources and the Jobs dashboard. The letter and assessment endpoints returned HTTP 200. These checks used no live provider or personal browser session.

| Capability | Current evidence | Remaining check |
| --- | --- | --- |
| LinkedIn public search | Previous layout failure. Disabled on the fresh workspace. | Resolve the layout issue and verify a permitted read and repeat cycle. |
| JobStreet PH public search | Previous access refusal. Disabled on the fresh workspace. | Confirm permitted access before any new request. |
| Job alerts | Intake available, both channels off. | Verify each saved search and [Apple Mail rule](LOCAL_WORKSPACE.md#linkedin-and-jobstreet-job-alerts) with a genuine delivery. |
| Matching and AI | Remote PH rule at 70% in Approval Queue. No active CV or ChatGPT connection at startup. | Activate a CV, connect ChatGPT and consent to an [Automatic discovery](LOCAL_WORKSPACE.md#automatic-discovery) session. |
| Letter and extension | Isolated exact-job and revocation checks passed. | Reload the extension. Check the original job and approved letter when a verified recommendation is available. |
| Submission | Gmail in fixture mode, no licensed feed. Both portals require manual submission. | Keep live sending off. Never use a discovery result as permission to send. |

Keep P2-06 open. Follow the [live checklist](PHASE_1_JOB_DISCOVERY.md#live-acceptance-for-each-platform) for each board. An empty workspace, successful health probe or simulated result cannot establish live coverage.

## Overnight preparation

[Overnight Agent](OVERNIGHT_AGENT.md) can prepare local letters using the same Phase 2 checks and the active run's approved résumé evidence. Only the exact current recommendation can release a letter to the Chrome assistant. Verified Freelancer projects can have a separate proposal suggestion. Neither action grants permission to submit.
