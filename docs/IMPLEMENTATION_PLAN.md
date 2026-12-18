 -# Implementation plan for automated discovery

**15 December 2026 · Approved implementation plan**

This plan covers the 27 tasks listed in the [discovery roadmap](TASKS.md#automated-discovery-roadmap) and audits the 55 tasks already checked at planning time. The roadmap records implementation and verification. Provider access retains its separate permission requirements.

## Approved regression fixes · 15 December 2026

The follow-up test at `673db00` found two failures outside the original isolated cases. The owner approved both fixes. Keep the existing worker, API, database and delivery boundaries.

1. **MATCH-01** Reproduce the zero score for the Browser test board and the two job alert examples. Update the shared, versioned extractor for explicit lists, short qualification bullets and cited proficiency statements. Verify independent CV references, missing skills, section boundaries, threshold behavior and reviewed portal drafts. Repeat the public board evaluation on the same disposable snapshot. Preserve the 70% default and frozen applications.
2. **BROWSER-01** Reproduce the confined launch failure with the bundled Chromium on this Mac. Select a supported installed Chrome on macOS when available, respecting an explicit executable selection. Keep the same sandbox, transient profile, mode and fail-closed behavior. Verify default discovery, visible review, cancellation, rejected destinations and the absence of submissions. Document configuration and fallback behavior.

Verify and commit each change separately. Re-run local acceptance, SQL, production builds and the browser suites with synthetic accounts. Keep real mail and private accounts disconnected. For the browser verification, wait for fresh dashboard data after remounting before advancing the test clock. Compare the polling assertion against an independent wall-clock check without changing the application interval.

## Workspace design · 16 December 2026

At a desktop width of 1,390 px, the dashboard uses a 498 px column and the twelve workspace links wrap onto two rows. Dashboard, Sources, Automation Center and both lead views inherit the sign-in form width. The redesign covers the existing React workspace and keeps the [route and interaction requirements](SPECIFICATION.md#dashboard-and-coverage).

1. Group the existing navigation by function in a desktop sidebar. Provide a keyboard-accessible mobile menu with a visible current page, Escape dismissal and focus return. Keep hosted-only and local-only destinations scoped to the appropriate workspace.
2. Use a light workspace with navy text, cobalt accents, system typography, consistent spacing and locally rendered icons. Give the profile form, CV picker and active version a clear hierarchy. Preserve file limits, activation, confirmations, status messages and form labels.
3. Give activity totals and the tracker the available width. Keep wide tables scrollable within their own regions. Style source health, discovery controls, queues, lead views, preferences and empty states consistently. Keep live and simulated counts distinct and preserve the existing filters, refresh behavior and deep links.
4. Check all local routes on desktop and phone layouts. Verify keyboard navigation, menu focus, uploads, errors, dialogs, tab navigation and the existing browser workflows with fixtures. Run the client build, TypeScript, configuration tests and diff checks. Use the existing client and local server policies.

## Baseline audit

The worktree was clean at `d346472`. The two commits ahead of the local `origin/main` reference change Markdown only. The discovery expansion, Freelancer Hunter, Facebook Client Hunter and Automation Center are specified and still open.

| Checked tasks | Implementation and evidence reviewed | Baseline finding |
| --- | --- | --- |
| Phase 0, 0.1–0.7 | [Configuration and local scripts](../scripts), [database migrations](../supabase/migrations), [SQL fixtures](../supabase/tests) | Found database ownership, canonical identity, job claims, RLS and private Storage boundaries. Database-backed evidence needs a fresh run. |
| Phase 1, 1.1–1.8 | [Express route wiring](../server/src/http/app.ts), [middleware](../server/src/middleware), [profile and Gmail modules](../server/src/modules) | Found baseline profile, admission, health and mail integration. Historical sign-in tasks apply to the original runtime. The local launcher serves the single-workspace flow. |
| Phase 2, 2.1–2.17 | [Application and CV modules](../server/src/modules), [worker handlers](../worker/src/handlers), [domain rules](../packages/domain/src) | Found CV and rule management, synthetic LinkedIn and JobStreet, licensed feed discovery, application review, mail handling, tracker and exports. Fixture adapter, qualification and input validation tests ran. |
| Phase 3, 3.1–3.8 | [Client routes](../client/src/app/main.tsx), [browser tests](../client/test) | Found profile, approval, rules, portal, tracker and connection views. Browser fixtures exercised review, optional drafting, portal confirmation, tracker editing and export. |
| DOC-01–DOC-09 | [Document contract](OJT_DOCUMENTS_PROPOSAL.md), [document module](../server/src/modules/documents), [document SQL tests](../supabase/tests/candidate_documents.sql) | Found private library, revision pinning and required review. The replacement-and-approval browser case passed. Storage, scanner and dispatch acceptance rely on the recorded historical run until rerun in a fixture. |
| LOCAL-01–LOCAL-06 | [Launcher](../scripts/local-start.mjs), [workspace migration](../supabase/migrations/20261210000100_local_workspace.sql), [local acceptance suite](../scripts/local-acceptance.test.mjs) | Found local startup, persistent services and restore handling. The reference run in the operations guide is historical. |

**Baseline checks before implementation.** Node 24.24.0 and npm 11.21.3. Domain, server, worker and client builds passed, including TypeScript checks. Vite emitted dependency warnings about module directives. Eight selected server and worker cases and eight browser cases passed. Five database-dependent cases skipped because Docker was unavailable. The completed regression and disposable acceptance runs are recorded under [QA-01](TASKS.md#phase-12--dashboard-and-acceptance).

## Gaps to resolve under the proposed plan

| Gap or risk | Proposed resolution and owning task |
| --- | --- |
| The [scheduler](../supabase/migrations/20261205000100_discovery_feed_checkpoints.sql) accepts at most 20 adapters per call, uses hourly rule cycles and has no source revision, run status or workspace pause. | DISC-02 and JOB-01 add bounded due scheduling and bind each job to the run, rule, source revision and cursor. Share provider reads only for equivalent queries and commit each rule's evidence under its own version check. Keep legacy fixture and licensed feed formats. Workspace pause stops new discovery reads, including legacy reads. Per-source disable rejects its in-flight commit. A workspace pause lets an already admitted page finish. |
| The [licensed adapter](../worker/src/adapters/licensed-json-feed.ts) bounds requests and rejects redirects. Its URL origin check does not verify the resolved destination at connection time. | JOB-01 enforces the approved public destination through connection establishment, plus origin and route checks, request budgets and cancellation. Verify forbidden addresses, mixed DNS answers, redirects and provider throttling with synthetic transports. WEB-02 independently verifies the browser network boundary and keeps the browser adapter disabled if it cannot enforce it. |
| [CV activation](../supabase/migrations/20261204001200_parse_and_activate_cvs.sql) updates the profile. It does not schedule evaluation of previously observed jobs. | JOB-04 adds bounded re-evaluation keyed by the activated CV and current rules. ALERT-03 feeds this path only when an alert has sufficient evidence. Preserve pinned application versions and never derive a recipient from an alert. |
| The portal queue supports copying. The contract requires both confined automation and a handoff in the same visible window. | WEB-03 verifies supported form behavior and an explicit release of browser control. Stop before submission, declarations or uploads. If the window cannot be safely handed over, present the copy workflow. Node Playwright stays in the local worker runtime. |
| Alert delivery, parser availability and verified coverage are separate. The proposed local rule has no working producer or sample deliveries in this repository. | ALERT-01 tests automatic delivery in an isolated local fixture and documents whether the installed client can supply trusted source context. Record F1 and FB-01 by source. A synthetic receipt can verify processing. Only permitted real delivery can verify live coverage. |
| Removing suppression content can also remove the link used to deduplicate a later delivery. Dashboard counts require stable identities even across repeats. | LEAD-01 records the minimum permitted digests of previously recognized identities, including the canonical-link digest when needed, until expiry. Erase source links and draft content on suppression. Deduplicate digest cards against current retained records, and reflect deletes and expiry in the associated projections. |
| Phase 4 contains earlier wording that directs a push after each task. The current request requires explicit authorization. | Apply the current Git instructions to all new work. Update the historical wording with verified roadmap progress after approval. |

## Task sequence

| Task | Implementation and acceptance focus |
| --- | --- |
| DISC-01 | Register validated source policy and synthetic examples. Test missing or expired rights, conflicting IDs, invalid destinations and restore behavior. |
| DISC-02 | Add forward migrations for settings, sources and runs. Test ownership, grants, due indexes, stale writes, cancellation, pause persistence and migration of an existing fixture workspace. |
| DISC-03 | Wire Sources and Automation Center through Express and React. Verify versioned controls, status labels, keyboard use, ownership and the existing Auto-Send warning. |
| JOB-01 | Extend the PostgreSQL scheduler, lease and budget path. Test fairness beyond 20 sources, cursor replay, connection checks, caps, recovery after sleep and independent failures. |
| JOB-02 | Add the Lever adapter and reviewed employer entries. Verify pagination, region, IDs and missing metadata with fixtures, then record one permitted read with dispatch off. |
| JOB-03 | Add the Greenhouse adapter. Verify bounded snapshots over 100 entries, changed snapshots, absolute URLs and unknown posting dates. Record one permitted read independently. |
| JOB-04 | Connect new observations to existing CV and canonical application rules. Add source filters and attribution. Test duplicate boards, CV activation, eligibility changes, uncertain answers and OJT review. |
| WEB-01 | Add Cheerio for a reviewed static source. Test known empty markup, parser drift, link safety and extraction limits. |
| WEB-02 | Add confined Playwright rendering for approved dynamic content. Exercise network restrictions, deadlines, cancellation, missing browser and cleanup using local fixtures. |
| WEB-03 | Add candidate-initiated assisted review for a tested form. Exercise preview and version changes, unsafe forms, expiry and manual fallback. |
| WEB-04 | Wire Background, Visible and Show Browser to the active run. Test focus, display failure, deferred mode selection, cleanup and Stop racing with commit on the host desktop. |
| ALERT-01 | Verify an automatic, scoped local notification handoff and document which source channels provide sufficient text, identity and a safe link. |
| ALERT-02 | Add the scoped intake job, secure local input validation, atomic receipt and acknowledgement. Test spoofed or unsafe files, replay, expiry, restore and rejected deliveries. |
| ALERT-03 | Implement LinkedIn and JobStreet job alert parsing. Cover complete, incomplete and generic alerts, later enrichment and existing qualification rules. |
| LEAD-01 | Add separate lead preferences, records and source references. Enforce owner and module boundaries, versioned review, suppression, deletion and retention. Test against a disposable workspace. |
| LEAD-02 | Implement evidence-based filters, ranking and local drafts. Test unknown values, filter changes, inference fallback and preservation of user edits. |
| F1 | Establish Freelancer newsletter feasibility and distinguish verified deliveries from fixture events and in-site alerts. |
| F2 | Split digests into validated projects. Exclude contests and closed listings and deduplicate repeated IDs. |
| F3 | Verify skills, age, currency and fixed versus hourly filtering, including project 40865906 as a historical fixture. |
| F4 | Build recommendations, drafts and bid tracking. Verify editable proposals, recorded actions, outcomes and reminders. |
| F5 | Replay project receipts after restart and verify one digest card per match. Check the boundary with site access, mail and OJT documents. |
| FB-01 | Verify group-by-group permitted intake and distinguish absent, insufficient and usable previews. |
| FB-02 | Exercise English, Filipino and Taglish buyer intent, ambiguous requests, promotions, duplicates and contact instructions. |
| FB-03 | Deliver group sources, client recommendations, draft review and tracking. Verify retention, suppression, accessibility and operation during an unrelated source outage. |
| DASH-01 | Add the dashboard and local digest. Verify date boundaries, source filters, unique counts, drill-down, stale status, keyboard navigation and recovery after returning to the page. |
| QA-01 | Re-run relevant FR-01 through FR-20 acceptance with the complete local application. Verify database isolation, existing workflows and the match freshness and dashboard latency targets. |
| QA-02 | Publish the verified local setup and per-source readiness. Rehearse pausing and restoring on fixture data. Audit every document under `docs/` and reconcile the task checklist against recorded evidence. |

Follow the phase dependencies in the roadmap. If an external source is unavailable, continue unrelated approved tasks and leave any criterion that depends on unavailable evidence open. Verify employer terms and scope before live reads. Live alert checks require a permitted delivery path that is already available without credential or account changes. Browser form assistance requires separate permission for a real form. Use disposable synthetic data for lifecycle and retention tests.

## Verification and Git

1. Reproduce the gap with a failing acceptance case where applicable. Reuse the existing router, worker, SQL and browser fixtures. Add coverage for new state, boundaries and regression cases.
2. For each task, compare the diff to its functional requirements, API, schema, trust boundaries and system flow. Run applicable tests, TypeScript checks and affected workspace builds. Run lint when the repo supplies a command. Check `git diff --check` and review the full task diff for unintended changes and sensitive information.
3. Record exact commands, results, skips, environment and source coverage in the roadmap or the owning documentation. Resolve failures before marking a task complete. Use an isolated, already provisioned fixture for PostgreSQL, Redis, Storage and scanner acceptance. If one is unavailable, report the affected checks as pending.
4. If authorized, put one verified task in each Conventional Commit. Repeat verification on the staged diff before committing and on the intended revision and branch before pushing. Keep the two existing local commits visible in the Git status report. Obtain explicit authorization before including any commits in a push.
5. Finish with a full documentation and regression audit, recorded measurements and the final Git status. Hold scope, requirement or architectural changes for approval.

## Approved page scanning · 17 December 2026

1. Extend the catalog with two tightly scoped local page policies and bounded parsers. Exercise real markup shapes with isolated tests before a permitted public read.
2. Schedule page reads through the intake queue with scoped database policies, independent of job rules and mail. Reuse the browser lock, request filtering, cancellation, lead persistence, evaluation, draft and tracker logic.
3. Add local group registration, source feedback and setup instructions. Verify URL restrictions, duplicate handling, pause, failure, lease and recovery behavior in a disposable workspace. Audit client, API and worker checks. Record unverified pages separately.

## Approved AI analysis for freelance opportunities · 17 December 2026

1. Keep model traffic in the local API using its existing ChatGPT plan service. Define validated, minimized evidence and a structured assessment with a personalized draft. Screen unsupported or unsafe responses.
2. Scope selection and persistence to eligible, current leads. Use bounded, sequential, opt-in polling independent of the browser tab. Store only validated results alongside the lead. Preserve owner edits and tracker decisions.
3. Add shared connection controls, explicit allowance and skill consent, status, ranked recommendations and a reviewable suggestion in both modules. Verify the migration, API and UI against isolated fixtures. Test account loss, request limits, replay, privacy, suppression, edits, and unchanged application approval. No live ChatGPT calls during verification.

## Approved AI Job Hunter · 17 December 2026

Follow [JOB-AI-01 through JOB-AI-05](AI_JOB_SEARCH_PROPOSAL.md#implementation-tasks-and-acceptance-gates) in order. Establish the service baseline first. Implement bounded consent and control before allowing any web calls. Validate cited discovery independently from private assessment. Gate automatic delivery at qualification and again before queueing. Complete dashboard and tracker verification with simulated providers and isolated storage. Preserve existing manual review and freelance paths throughout.

## LinkedIn and JobStreet discovery · 17 December 2026

1. **JOB-SOURCES-01** Register opt-in LinkedIn and JobStreet PH channels. Reuse the private notification handoff and existing receipt, source and portal controls. Provide a local Mail rule producer with a bounded, authenticated, minimized input and an explicit setup command. Test against synthetic messages, provider failures, duplicate and disabled sources, and the real local database schema.
2. **JOB-SOURCES-02** Offer recent eligible alerts as optional targets for employer searches. Pin selections, enforce source status, project public fields only, and verify UI, privacy, deduplication, application gates and regressions. Document activation and limits. Verify builds, SQL, browser and server tests in isolation. Do not install personal rules or send applications. Real delivery and external account capabilities remain unconfirmed until independently observed.

### Direct job discovery approved by the owner

1. Add two fixed browser catalog entries, constrained index and detail extraction and one hourly cycle per platform. Check duplicates, eligibility, access barriers and stop behavior.
2. Expose opt-in controls and recent links, then integrate part-time AI engagement with the existing CV, dashboard, letter and portal flows.
3. Exercise synthetic pages, database scheduling, local API, UI, builds and type checks before scoped public checks. Record actual coverage for each platform separately.

### Approved automatic job applications

1. Extend the bounded job session and add channel eligibility checks.
2. Bind queued drafts to live run consent and reuse dispatch admission, limits and receipts.
3. Add dashboard and stop controls. Exercise the approval, manual portal and email regressions on isolated data.

### Visible job browser assistant

1. Bind visible job navigation to the same approved index, parsed IDs, cancellation and request limits as the scheduled worker. Add public navigation links and explain scanner status.
2. Connect the existing job assessment and draft to visible assistance. Preserve manual fallback and keep unverified form adapters disabled.
3. Exercise simulated board pages, malicious navigation, cancellation, unsupported fields, stale drafts and the dashboard and portal regressions without using personal sessions or sending applications.
4. Add the approved local extension and a short-lived workspace link. Pass a bounded selected job to AI job search, reuse the evidence and assessment service, then require an explicit user action before inserting a letter for the same job. Test both sites using intercepted Chrome fixture pages with no network or submission.

### ChatGPT preview recovery

1. Reproduce missing deltas and CR framing in synthetic streams and exercise them through a part-time job preview.
2. Handle complete assistant text and event boundaries in the shared reader. Retain existing limits, validation and web citations. Distinguish stream failure from invalid search criteria in the existing error display.
3. Verify incomplete and malformed responses, single-attempt behavior, job previews, drafts, web searches and lead analysis using isolated fixtures. Do not send live requests.

### ChatGPT response formats

1. Reproduce missing or mismatched response headers and empty bodies in isolated tests.
2. Set the response media preference and reuse the bounded reader and completion validator across accepted formats.
3. Exercise job previews, error redaction, quota handling and shared callers. Restart the idle workspace in test mode after verification.

### Stopped AI job runs

1. Reproduce the loss of response and database errors in a running search.
2. Carry typed ChatGPT failures through web search. Identify local database failures separately and show the operation and safe reason in the existing run summary.
3. Verify privacy, restart, stale results, limits, no retries and browser recovery in isolated tests. Restart the local workspace when idle after verification.

### Automatic job discovery and AI search · 18 December 2026

The owner approved the [Phase 1 plan](PHASE_1_JOB_DISCOVERY.md), including autonomous query refinement, with [separate acceptance tasks](TASKS.md#phase-1--automatic-job-discovery-and-analysis). Establish the application boundary before processing board matches. Verify the pure search policy, owner-scoped persistence, bounded session and local UI separately and together. Keep real LinkedIn and JobStreet verification separate from fixture acceptance.

### Job assistant · 18 December 2026

Follow the [Phase 2 sequence](PHASE_2_JOB_ASSISTANT.md#sequence-and-acceptance) and [verification tasks](TASKS.md#phase-2--job-assistant). Verify alert separation and optional web search failures first. Recheck recommended jobs and CV evidence before preparing letters locally and again on release to the selected Chrome tab. Keep automatic email on its separate licensed intake path. Record live evidence for each board independently.
