# Phase 1 — Automatic job discovery and analysis

**Approved for implementation · 18 December 2026 · Includes autonomous AI search**

The [Phase 2 decision](PHASE_2_JOB_ASSISTANT.md) adds an optional local letter after a verified recommendation. The original discovery criteria, source suspensions and submission restrictions below still apply.

The goal is to leave the Mac running and return to a ranked list of jobs with evidence, original links and in-app notifications. Once configured, each board works independently without selecting tabs, copying postings or repeatedly pressing Search. This proposal covers LinkedIn and JobStreet Philippines only. No application creation, cover letters, sending, bidding or portal submission belongs to this flow.

**Decision.** Implement the [work sequence](TASKS.md#phase-1--automatic-job-discovery-and-analysis), discovery-only storage and processing, discovery-scoped matching changes, in-app notifications and the search agent below. Keep current access controls. A new provider, broader access or account permissions would require a separate decision. Approval of this plan does not grant AI data sharing or clear an access block.

### Approved addition · AI search agent

Offer a bounded, explicitly consented session that can start immediately and repeat hourly. ChatGPT selects alternative role and technology queries within the approved part-time PH web-development criteria using the selected evidence and prior results. Search public terms only. Check real cited postings against the existing web provider allowlist. Keep unverified web leads separate from verified opportunities. Use the current registered, fixed LinkedIn and JobStreet readers and their alerts as independent input. AI can prioritize and search for matching employers on permitted web sources. It cannot change the approved URLs, grant access to a blocked source or submit applications.

Keep local evaluation and storage independent of model availability. Track the query, timing, source, outcome, usage and failure safely. Apply consent and input revision checks before and after provider calls. Stop on disconnection, pause, limits or expired authority. Do not restore a sharing session after restart. Verify refinement after empty results, query validation, attribution, deduplication, restart, consent and zero side effects with isolated tests, then record live evidence separately.

## 1. What is working today

The local service answered readiness checks, but **neither board has delivered a verified job** in the inspected workspace. The fastest permitted route to test is existing saved-search email delivery, in parallel with diagnosing the two public readers. Email delivery depends on the platforms' schedules and the contents of their messages. An hourly timer cannot guarantee hourly alerts or complete job descriptions.

### Runtime evidence

Observed on 18 December at approximately 06:53 Asia/Manila. Git was clean on `main` at `d1f6af9`, aligned with the local `origin/main` reference. The previous two commits addressed ChatGPT response handling. No remote fetch, source reset, live board request, account access or workspace write was needed for the audit.

| Channel | Configuration and observed history | Current conclusion |
|---|---|---|
| LinkedIn direct · `linkedin_web_ph` | Enabled, 60 minutes. Five retained failures in order, one throttle, three browser confinement failures, then `browser_layout_unavailable`. Last attempt started 17 Dec at 16:38:02. | Suspended. No next check, previous success or preview visible. |
| JobStreet direct · `jobstreet_web_ph` | Enabled, 60 minutes. One retained failure, `provider_authorization_required`, 17 Dec at 08:05:49. | Suspended. No next check, previous success or preview visible. |
| LinkedIn alerts · `linkedin_mail_ph` | Enabled, script installed. No recorded delivery, run or preview. | Waiting for real evidence. Event driven, no scheduled website check. |
| JobStreet alerts · `jobstreet_mail_ph` | Enabled, script installed. No recorded delivery, run or preview. | Waiting for real evidence. Event driven, no scheduled website check. |

The local API at `127.0.0.1:3000` was ready. Six Compose services were running. Discovery was unpaused with no active runs. The Jobs dashboard showed zero live observations, incomplete leads, matches and actions for the current local day. The active CV had 74 selectable evidence entries. Two rules were enabled. ChatGPT was disconnected, recent assessments and alert targets were empty, licensed discovery was unavailable and Gmail was in fixture mode. These are point-in-time observations. Run history has finite retention.

Read-only checks used `/health/ready` and the local v1 automation, discovery sources, runs, previews, job alerts, job AI status/options/recent, Jobs dashboard, Gmail connection and rules endpoints. Both installed scripts pointed at the expected checkout, Node, channel and port. Apple Mail was closed. Installation does not establish that rules are active. Saved searches, account notification settings, enabled Mail rules, authentic sender formats and actual delivery remain unverified. No inbox or private Chrome profile was inspected.

### Pipeline audit and root causes

| Component | Finding and consequence |
|---|---|
| Mac launcher, Docker, PostgreSQL and Redis | The host runs the local API, client and workers alongside containerized dependencies. The scheduler checks due sources about once a minute. PostgreSQL owns durable jobs and runs. Redis enforces request budgets. A healthy container does not demonstrate board access. |
| [Scheduler](../supabase/migrations/20261217000500_direct_job_search.sql) | An enabled rule permits one shared index read per source revision per cycle. A recorded hard failure suppresses that revision. This explains both missing next checks. [History cleanup](../supabase/migrations/20261215001500_retire_discovery_history.sql) can remove the only evidence of a block after 30 days. This creates a future risk of an unattended retry. |
| [Public readers](../worker/src/adapters/job-search-pages.ts) | A confined Playwright page displays bounded HTML fetched by the pinned reader. Page JavaScript and subresources are disabled. Cheerio reads the resulting markup. One index and at most eight details are read. The early title filter misses some requested roles. Mode extraction depends on a location element. One malformed detail can interrupt a batch. |
| [Mail intake](../worker/src/adapters/job-mail.ts) and [parser](../worker/src/adapters/job-alert.ts) | Mail must deliver a matching message while local intake is accepting handoffs. No historical backfill exists. Generic messages yield counts, sparse cards yield previews, detailed cards can enter qualification. Missing work mode blocks both existing rules. A direct link alone cannot prove availability. |
| [Matching](../packages/domain/src/qualification.ts) and [worker](../worker/src/handlers/qualification-job.ts) | Location and mode are independent hard conditions. Even an otherwise perfect role can fail. The existing worker can create an application and enqueue tailoring. Discovery must use the pure evaluation logic without those side effects. |
| [AI search](../server/src/modules/job-ai) | The web search targets Lever and Greenhouse. Its failure can stop the run before local assessment. The assessment workflow depends on recent eligible observations and an application draft. Stream, JSON and run errors have better diagnostics at this revision. Live provider behavior remains unverified. |
| [Extension](../extensions/job-assistant) | A user-selected job and a workspace linked for ten minutes are required. The selected-job endpoint is temporary, with no scheduled ingestion. Keep this optional manual tool unchanged. |
| [Source status](../server/src/modules/discovery/discovery-repository.ts) and [dashboard](../server/src/modules/dashboard/dashboard-repository.ts) | An untouched channel can appear ready. A completed empty scan can count as verified. AI search shows enabled mail channels. Current daily job metrics depend partly on applications and omit a complete discovery list. These signals can be mistaken for working scans. |

### Reproduced matching errors

Both current rules require the same normalized phrase `part time`, location `Angeles City`, mode `remote`, approval queue and 70%. The second rule does not cover the joined spelling. A read-only run of the existing evaluator used the saved rule definitions, one synthetic React skill and a synthetic open Web Developer listing requiring only React. No sample was saved.

| Variation from part-time remote in Angeles City | Observed | Proposed |
|---|---|---|
| Baseline | 100% | 100% |
| Location Philippines, remote | Excluded | Eligible with PH evidence |
| Location Angeles City, Pampanga, remote | Excluded | Eligible |
| Missing mode | Excluded | Show missing evidence, no qualification |
| Employment spelled “parttime” | Excluded | Recognize the alias |
| Explicitly unpaid | 100% | Exclude |
| Node.js Developer | Excluded | Evaluate as a target title |

These rule defects affect jobs **after** retrieval. They cannot explain the two upstream failures.

## 2. Discovery methods and limits

Each [registered source](../server/src/integrations/source-catalog.ts) retains its own method, owner switch, revision, budget and evidence. Enabling alerts never enables a browser. A working alert never clears a failed scanner.

### LinkedIn

- The registered search is `https://www.linkedin.com/jobs/search/?keywords=Web%20Developer&location=Philippines&f_JT=P`. It expresses the intended part-time PH search but covers one query and a limited result window. Current reachability and the provider's interpretation of the filter are unverified.
- The parser expects `.jobs-search__results-list .base-search-card`, canonical numeric job links and `.show-more-less-html__markup` on details. Missing cards without a recognized empty marker, unusable card identities, missing detail text and some page navigation errors share one result. The last error does not establish a layout change. The reader cannot run a client-rendered site. Whether this result actually required JavaScript is unknown.
- During an authorized diagnostic, record the failing stage, response status, known marker counts and parser version. Correct selectors only against confirmed permitted content. If rendering or sign-in beyond the existing reader is necessary, stop that method. Do not enable general JavaScript, authenticated sessions or new network destinations.
- For independent intake, use [LinkedIn saved-search alerts](https://www.linkedin.com/help/linkedin/answer/a511279/job-alerts-on-linkedin?lang=en). Select daily email for relevant searches. Weekly delivery is also possible. A daily email may contain only summaries.

### JobStreet Philippines

- The registered search is `https://ph.jobstreet.com/web-developer-jobs/in-Philippines/part-time`. Its intent is suitable. The route and current availability cannot be validated from the failed request.
- The [transport](../worker/src/adapters/source-http.ts) maps HTTP 401 and 403 to the observed reason before parsing the affected response. Its 999 mapping applies only to LinkedIn. **The confirmed cause is a refused HTTP read.** The retained record cannot distinguish the status, index versus detail, or provider policy responsible. A parser change cannot resolve that refusal. No JobStreet access change is proposed without better evidence.
- Keep suspended. First check applicable provider authorization for this route and method. Only after owner re-enablement under that permission, use the bounded reader to capture the status and stage once. Stop on another refusal. Validate JobStreet card identity, `jobAdDetails`, work type and location only on admitted responses. If the provider requires a different integration, document the blocker and request approval separately.
- [JobStreet defines Job Alerts](https://ph.jobstreet.com/privacy) as emails based on saved searches. Confirm PH saved searches and delivery independently. Validate a genuine alert rather than assuming the registered template matches current mail.

### One-time alert setup and ongoing operation

1. The owner handles any required sign-in and authorization. Check each board's saved searches and email switches. Use a small group of searches covering web, frontend, backend, full-stack, specific technologies and software development. Apply part-time and PH remote filters where supported. Never infer eligibility from a search filter.
2. Check [Apple Mail rules](https://support.apple.com/guide/mail/automatically-sort-incoming-emails-mlhlp1190/mac) against the [existing local setup](LOCAL_WORKSPACE.md#linkedin-and-jobstreet-job-alerts). Require the intended account, exact sender and corresponding installed script. The registry expects `jobalerts-noreply@linkedin.com` and `jobmail@s.jobstreet.com.ph` respectively. Verify these against permitted new deliveries. An unexpected sender or template stays unsupported.
3. The Mac must be awake with the local launcher, required Docker services and Apple Mail running. Keep Gmail API sending in fixture mode. The incoming Mail rule is independent of the Gmail send integration. The extension and ChatGPT connection are unnecessary for ingestion.
4. Keep authenticated delivery checks, direct HTTPS job links, attachment rejection, 24-hour age limit, 1 MiB mail limit, 100-card limit, private atomic handoff and transactional receipts. Do not follow tracking redirects. Reprocess pending accepted handoffs safely after restart. A message arriving while the producer is unavailable may be missed. Report this coverage gap. No mailbox history scan.
5. Show handoff readiness, last accepted delivery, rejected or unrecognized count and last usable listing separately. Report missing evidence as unknown when the producer never runs. Do not assume a specific Mail rule failed from silence alone. No repeated manual imports.

### Alternatives

The [LinkedIn Job Posting API](https://learn.microsoft.com/en-us/linkedin/talent/job-postings/api/sync-job-postings) concerns publishing jobs. [SEEK's developer portal](https://developer.seek.com/) describes recruitment integrations for partners. Neither establishes a candidate-wide search feed available to this workspace. Prefer a scoped, approved read feed if one becomes available. Reuse the licensed adapter after reviewing allowed fields, frequency, retention and terms. No new integration, expanded query catalog, browser permissions or credentials are included here. Employer-site results remain separately attributed.

## 3. Proposed architecture

Retain the current React app, local Express API, TypeScript workers, PostgreSQL queue and Redis budgets. Do not add another scheduler or a background extension. The current [architecture](ARCHITECTURE.md), [automation rules](AUTOMATION_ENGINE.md), [flows](SYSTEM_FLOW.md) and [HTTP contract](SPECIFICATION.md) remain in effect until approval.

~~~mermaid
flowchart TD
    L[LinkedIn timer] --> LR[Confined LinkedIn reader]
    J[JobStreet timer] --> JR[Confined JobStreet reader]
    M[New platform email] --> R[Matching Mail rule and script]
    R --> H[Authenticated private handoff and receipt]
    LR --> N[Validate fields and source identity]
    JR --> N
    H --> N
    N -->|Insufficient evidence| U[Incomplete leads or reason counts]
    N -->|Usable| O[Deduplicate and persist provenance]
    O --> E[Discovery-only CV and rule evaluation]
    E --> D[Dashboard and local notices]
    U --> D
    E -->|Eligible and consented| A[ChatGPT suitability assessment]
    A -->|Validated result or safe status| D
~~~

### Scheduling, isolation and recovery

~~~mermaid
flowchart LR
    Due -->|Enabled and allowed| Running
    Running -->|Complete or recognized empty| Scheduled
    Running -->|Temporary failure| Backoff
    Backoff -->|Budget available| Due
    Running -->|Access or structure failure| Suspended
    Suspended -->|Owner reviews and re-enables| Due
    Running -->|Pause or cancel| Stopped
    Stopped -->|Resume or next eligible cycle| Due
    Scheduled -->|Interval elapsed| Due
~~~

- Keep configurable 60-minute direct defaults, registered bounds and one in-flight cycle per source revision. Share reads across rules. Keep the existing one-index/eight-detail cap, timeouts, per-host limits and permission expiry. Alerts are event driven. No invented next-email time.
- Reuse current retry limits, backoff and provider retry advice for transient failures only. Record the next eligible time. Exhaustion ends the attempt. Never retry an access denial, redirect, login, challenge or unknown layout automatically. Distinguish browser confinement errors from provider failures. Keep safe partial observations where valid and label the incomplete run. Stop all further reads for that source on a barrier.
- Persist suspension independently of run cleanup. Reconstruct existing current-revision blocks from retained failures. Require review for ambiguous legacy states. Interval changes, cleanup, restart, global resume and a successful alert must never clear a hard block.
- Preserve leases, cancellation, revision checks and worker fencing. Stop prevents late writes. A source-specific failure leaves other sources available. Recover abandoned leases and run at most one overdue cycle per source after downtime. Never replay all missed hours. Keep existing pause, restore and retention semantics.

### Listing identity and evidence

1. Accept only registered, permitted fields. Preserve platform, numeric external job ID, safe canonical original URL, title, employer, description, employment type, work arrangement, location, salary range with currency and period, required skills, experience, posted date, deadline, availability, first discovery, last seen and last verified times. Record the source, method and evidence behind each decision. Store unknowns as null. Check field permissions before expanding an adapter. Never store raw mail, HTML, tracking parameters or contact data.
2. Distinguish generic messages, incomplete leads, assessable listings and verified openings. A safe link, employer and title suffice for an incomplete lead. A detailed authenticated alert may support a **provisional** score if permitted. It cannot establish that a job is still open. Require current trustworthy evidence of availability for verified qualification. Never follow an alert link outside a separately authorized reader. Do not infer expiry from absence on a results page.
3. Map both the current URL digest from alerts and the reader's ID to the same workspace, platform and job ID. Preserve separate observations, the existing canonical employer/title relationship and pinned application history. Upgrade a sparse lead when stronger evidence arrives. Distinct posting IDs with the same title require independent identity unless corroborated. Flag possible cross-board duplicates without merging conflicting vacancies. Count a confirmed duplicate once per suppressed observation, including concurrent delivery. A replayed receipt changes no counters.
4. Refresh last seen on repeat observations. Re-evaluate on material content, status, CV, policy or rule changes. Timestamp-only changes never spend AI quota or create new notices. Recheck deadlines before display, assessment and notification. Hide stale recommendations and keep the reason.

### Proposed rule changes requiring approval

- Keep **70%**, existing CV, remote-only preference and approval settings. Use a versioned discovery policy scoped to these two boards. Show the effective criteria and differences next to each rule. Preserve existing rule records, unrelated matching and application eligibility. Do not overwrite saved rules or silently broaden other workflows.
- Accept explicit part-time, part time or parttime evidence, including contractual roles with part-time hours. Prefer stated flexibility. Flexible hours or a contract alone cannot establish part-time work. Exclude full-time-only, negated part-time, internship, OJT, unpaid, unrelated, closed and expired roles. Handle mixed schedules using explicit applicant options. Flag contradictions and missing facts.
- Require explicit remote evidence plus PH eligibility. Accept Philippines-wide roles, explicit availability to PH applicants, and verified local PH locations, including compound place names. Prioritize Angeles City, Pampanga, Clark and Central Luzon. A PH search URL or “remote” alone is insufficient. Reject explicit country restrictions that exclude PH applicants. Keep on-site and hybrid roles outside the match set.
- Share title normalization between prefilter, evaluation and AI selection. Preserve existing aliases and support Web, Website, Full-Stack, Frontend, Backend, React, Next.js, Node.js, Laravel, PHP, JavaScript, TypeScript, WordPress, Shopify, Web Application and Software Developer, plus Software Engineer. Require web-development context for broad software titles. A target title is never evidence of a CV skill.
- Compute the existing floor of 100 × distinct required skills evidenced in the active CV ÷ distinct explicit required skills. Show hard checks, matching and missing skills, cited experience, concerns and reasons for exclusion. Missing CV, requirements or mandatory facts get a specific waiting or insufficient-evidence state. Never report a calculated percentage for an empty denominator.
- Rank current qualified jobs first by score, then validated AI recommendation, preferred location, flexibility, freshness and stable ID. Keep pending AI visible and sortable. Incomplete, rejected, expired and simulated entries stay out of live qualified totals.

### Independent AI analysis and notifications

Use the existing local ChatGPT Plus connection and limits. Offer a separate, explicit analysis-only session for selected rules and CV evidence. No web-search prerequisite, selected tab, letter or draft dependency. First persist discovery and deterministic decisions. Never call the application-producing qualification procedure from this flow, including when another rule permits Auto-Send or another source shares an employer and title.

Queue only eligible current evidence. Send the smallest permitted public job excerpt and consented relevant CV excerpts. Treat listings as untrusted data. Disable tools for this assessment, validate structured output, require evidence references and reject unsupported claims. Show suitability, strengths, relevant experience, missing skills, hours and location compatibility, concerns, recommendation and explanation separately from the deterministic score. AI cannot override hard checks or invent qualifications.

Check consent, session, quotas, pause, source policy, active CV, rule version, evidence digest and freshness before requesting and before writing. Keep pending work locally on failure. Show disconnected, consent needed, limit reached, provider failure and invalid response distinctly. Honor the existing stop and manual recovery rules. After restart, require a new authorized session before any provider call. Resume only eligible, unchanged work and discard stale responses. Local discovery and notices continue without AI.

Create one durable in-app notice per new qualified vacancy, even if AI is offline. Update the same card when AI finishes. Support unread and read states. Acknowledge only on user action. No outbound mail, desktop permissions or messages.

## 4. Data, API and dashboard proposal

### PostgreSQL

Extend the [schema](DATA_SCHEMA.md) with additive migrations and owner-scoped projections. Reuse existing jobs, runs, receipts, previews, opportunities and listing sources. Validate the migration on a disposable copy of the schema before touching local state.

| Area | Proposed change and invariant |
|---|---|
| Source and run | Persist suspension reason, stage, revision and time separately from run history. Include safe HTTP status, parser version, attempt, retry, success and last real listing timestamps, method and aggregate counters. Keep current 30-day run cleanup independent of active suspensions. |
| Observations | Add missing nullable fields and a unique workspace/platform/external-ID mapping across methods. Index source/time and canonical identity. Backfill only unambiguous links, preserve pinned references, never upgrade historical verification on migration. Keep preview and source retention limits. |
| Matching and analysis | Store a discovery policy revision, per-vacancy deterministic decision and versioned assessment independent of draft-bound `job_ai_findings`. Bind inputs to workspace, material listing digest, CV, rule, evidence selection and evaluator version. Enforce one current result per input, retain only permitted evidence and index pending work. |
| Notices | Add a unique vacancy/event key, created and read times and a reference to the current result. Write with the qualification transaction. Apply workspace isolation, least-privilege access, expiry, erasure and restore safeguards to every new record. |

Use a discovery-only processing path for these source IDs from ingest through every re-evaluation trigger, including CV activation, rule edits, retries and mixed-source merges. Block unintended fallback through legacy workers. Existing applications, drafts, user edits and historical facts remain unchanged. Recovery disables the new path without routing pending items into applications.

### HTTP and React

All paths below are relative to `/api/v1`. Keep local admission, strict request schemas, safe errors, owner-scoped queries, optimistic versions and existing pause, cancel, cadence and history controls.

| Proposed contract | User-visible behavior |
|---|---|
| Extend `GET /discovery/sources`, source runs and `GET /discovery/job-alerts` | Separate rows for each board and method on Dashboard, Sources and AI search. Show enabled, running, last attempt, last successful operation, last genuine listing, next scan or reason absent, last notification, counts discovered and qualified, exact safe reason and recovery action. |
| Extend `GET /dashboard?module=jobs` | Show distinct retained jobs, first seen today in profile time, current qualified, awaiting AI, recommended, duplicates prevented and expired. Label time windows. Count incomplete leads separately. Reconcile per-source counts without double-counting shared jobs. Keep current application counts intact. |
| Add `GET /discovery/jobs` and `GET /discovery/jobs/:id` | Search title, employer and permitted text. Filter by board, method, verification, arrangement, employment, score, date and AI state. Sort by rank, score, date, company or title using stable, owner/filter-bound cursors. Show title, company, platform, employment, work mode, salary, match, recommendation, posting date and original link. Details show evidence, gaps, dates and attribution. |
| Add `GET/POST/DELETE /discovery/job-analysis` | Show status, explicitly start a bounded session or stop it. Reuse existing consent controls. No delivery authority. |
| Add `GET /discovery/notices` and `PATCH /discovery/notices/:id` | List local notifications and mark read idempotently. Link to the exact opportunity. |

Use existing accessible cards, tables and controls. Show **Disabled**, **Paused**, **Waiting for first delivery**, **Scheduled**, **Running**, **Backoff**, **Blocked**, **Partial**, **Checked, no results** or **Stale** as applicable. Separate operating state from verified evidence per source revision. An empty success updates the check time only. Keep prior timestamps visible with their scope. Refresh active status every five seconds, dashboard within 60 seconds and on focus. Mark outdated views on failed refresh. Keep fixtures separate.

## 5. Implementation and verification gates

Follow [TASKS.md](TASKS.md#phase-1--automatic-job-discovery-and-analysis) in dependency order. Keep existing manual and unrelated workflows intact. No live source activation before the discovery-only boundary passes regression tests.

### Baseline at d1f6af9

Tested an isolated Git archive with local fixture settings, disposable PostgreSQL 17 and headless browser fixtures. The five configuration checks and 39 selected worker, API and client tests passed with zero failures and zero skips. Coverage included both parsers and mail channels, transport, scheduler, qualification, dashboard, AI sessions, selected tabs and the unpacked extension. All 53 migrations and both discovery SQL suites passed. Domain, server, worker and local client builds and server type checking passed. The client build emitted nonfatal dependency directive warnings. No lint script was configured. These results verify existing test cases only.

| Feature | Implemented at baseline | Tested in isolation | Live verified for this goal |
|---|---|---|---|
| LinkedIn discovery | Direct and alert adapters | Yes | No, direct blocked |
| JobStreet discovery | Direct and alert adapters | Yes | No, direct blocked |
| Background scheduling | Existing shared scheduler | Yes | No successful recurring board reads |
| Notification intake | Producer, scripts and worker | Yes | No genuine delivery observed |
| Job extraction | Partial field coverage | Yes | No |
| Duplicate prevention | Existing canonical and receipt controls | Partial, cross-method proof pending | No |
| CV matching | Existing application path | Yes, rule gaps reproduced | No real board match |
| AI analysis | Existing draft-oriented path | Existing sessions only | No |
| Dashboard synchronization | Existing daily digest | Existing metrics only | No real discovery shown |
| Restart recovery | Existing leases and session reset | Partial | No end-to-end recovery observed |

### Required regression tests

- **Safety first.** Compare before/after application, draft, dispatch, send, upload and portal action records. Require zero Phase 1 effects during discovery, rule and CV edits, mixed Auto-Send rules, common employer/title across sources, reconnect, cancellation, restart and retries. Keep Gmail in fixture mode. Preserve unrelated application, extension, OJT, freelance and client flows.
- **Readers and triggers.** Exercise valid, empty, sparse, changed layout, missing identity, inconsistent detail, expired post, redirects, 401, 403, 429, login, challenge, timeout and blocked destinations. Test wrong sender, unauthenticated message, unsupported template, tracking link, attachment, replay and late delivery. Verify no raw content in logs. Keep the sandbox and request limits intact.
- **Persistence and evaluation.** Test concurrent workers, duplicate receipt and cross-method observations, evidence upgrade, same titles with different IDs, stale leases, pause, restore, abandoned work and suspension beyond 30 days. Include the reproduced location and title cases, missing CV, PH exclusions, mixed schedules, unpaid, experience gaps, 69/70% boundary and unscorable listings.
- **AI and UI.** Test absent consent, disconnection, rate limits, invalid stream/JSON, changed evidence, malicious listing instructions and stale responses. Exercise all source states, notices, ranking, timezone boundaries, pagination, search, keyboard navigation and offline recovery. Measure p95 first page ≤1 second on the documented 10,000-row-per-category workload and intake commit to visible match ≤5 minutes. Measure provider lag separately.
- **Release discipline.** Run relevant unit, SQL, integration, browser, type, lint where configured and production build checks. Inspect diffs and sensitive-data exposure. Verify docs and record evidence before checking any task, committing or pushing. Use focused Conventional Commits within existing authorization. Repeat checks before push. Never suppress a failing check.

### Live acceptance for each platform

Record each method independently. Keep the platform unverified until an end-to-end result is observed. Successful alert delivery with a sparse card verifies intake only. Direct scanning remains blocked until separately proven.

1. Start from an authorized source with Gmail in fixture mode, no application run and a recorded baseline. Leave the Mac running without manual searches or extension actions. Observe a due cycle or a genuine, automatically delivered platform email. Record the local timestamp, revision, method, run and receipt outcome without private content.
2. Trace an actual job from that method to the correct public URL, platform ID, evidence and dashboard row. Record missing fields. Confirm that an eligible job is evaluated with the active CV, rule revision and 70% threshold. Show an in-app notice for a genuine qualifying result. If none qualifies, keep that check pending.
3. Demonstrate repeated real observation or delivery without a duplicate job or notice. Observe a second unattended scheduled cycle or another genuine automatic delivery for that method. Report gaps if the provider supplies no repeat evidence. Never forward or replay personal mail to manufacture a pass.
4. Show that a failure on one board is accurately reported and the other can proceed. Confirm discovery continues while AI is unavailable. With separate owner consent, verify a real grounded analysis and ranking. Confirm restart recovery without clearing a block, restoring AI consent or duplicating work.
5. Verify zero applications, drafts, submissions and outbound communications caused by this flow. Record counts and timestamps in the final report alongside changed files, architecture, test results, Git history/status, run and monitoring instructions, remaining owner setup and an updated readiness matrix.

If no permitted channel supplies sufficient evidence, leave the affected checks open. Report the exact method, last result, dependency and next safe action. Continue independent work. Never imply access, job coverage or availability from a green switch, synthetic test or healthy service.

## 6. Implementation report

**18 December 2026 · Verified locally with fixtures. Live acceptance is open.** The changes are in the repository. The inspected running API still serves the prior version. The launcher provisions local service roles and storage access during startup. The audit left that process, workspace database, accounts, settings and saved rules untouched.

### What changed

| Area | Implementation |
|---|---|
| PostgreSQL and matching | [Board records and evaluation](../supabase/migrations/20261218000100_discovery_job_matches.sql), [domain policy](../packages/domain/src/job-discovery.ts) and [worker](../worker/src/handlers/qualification-job.ts) preserve canonical links, match evidence, explicit exclusions and unique notices. A shared opportunity with a board observation is excluded from automatic application creation even when another origin provides an email address. |
| Source reliability | [Durable suspension](../supabase/migrations/20261218000200_board_health.sql), [bounded readers](../worker/src/adapters/job-search-pages.ts), [notification parsing](../worker/src/adapters/job-alert.ts) and [source reporting](../server/src/modules/discovery/discovery-repository.ts) distinguish HTTP denials, layout stages, partial results, cancellations, idle periods and confirmed evidence. |
| Search and analysis | [Agent](../server/src/modules/job-ai/discovery-agent.ts), [query and evidence policy](../server/src/modules/job-ai/discovery-policy.ts), [storage](../server/src/modules/job-ai/discovery-store.ts) and [owner-scoped schema](../supabase/migrations/20261218000300_discovery_agent.sql) support opted-in hourly search and independent assessments. Private planning selects public role names. Web search receives those terms and optionally approved public employer/title pairs. Advice references selected CV and job evidence. |
| UI and API | [Automatic discovery](../client/src/features/job-ai/discovery-agent.tsx), [job list and evidence](../client/src/features/dashboard/discovered-jobs.tsx), [status](../client/src/features/discovery/job-channel-status.tsx) and [routes](../server/src/modules/dashboard/jobs-router.ts) expose source-specific controls, searchable rankings, current assessments, notices and original links. The prior brief workflow remains under **Search and draft**. |

The board catalogs still permit only their registered public queries, one index and up to eight details per cycle. The agent cannot grant itself access, change the destination or use a personal Chrome session. Approved title aliases and Philippine remote eligibility apply to board discovery only. Some fields can remain unknown, including dates beyond a source's registered field scope. Employer web citations remain unverified leads. The session history ends when the API restarts. Recent cited URLs and qualified board decisions persist.

### Verification evidence

- The combined run used a separate working copy without workspace settings, PostgreSQL 17 on temporary storage, Redis, network-isolated ClamAV, browser fixtures and simulated providers. All **102 tests passed** with zero skips or failures. The initial recovery test lacked its prerequisite populated workspace. Running local acceptance first resolved that setup failure. All 56 migrations and the controls, retention and board suspension SQL suites passed.
- The [board integration](../worker/test/job-search-pages.test.mjs) simulated a LinkedIn login barrier while JobStreet completed two scheduled cycles. It produced one 100% match, one duplicate, one notice, one evidence-backed assessment and zero board application, draft or dispatch rows. It also verified that pausing discovery stopped the agent. [Matching checks](../worker/test/discovery-matching.test.mjs) covered mixed Auto-Send sources, legacy worker admission, revisions and rechecks.
- [Agent tests](../server/test/discovery-agent.test.mjs) covered hourly query changes, unsafe output, consent withdrawal, quota, connection loss, stale evidence, duplicate citations and persistence. [Browser tests](../client/test/discovery-agent-browser.test.mjs) exercised explicit sharing, start, stop, blocked status, narrow screens and the separation from drafting. Provider calls and job content were simulated.
- [Board benchmarks](../server/test/dashboard.test.mjs) over 10,000 synthetic postings measured p95 **82.3 ms** for jobs and **113.1 ms** for the Jobs dashboard over 20 requests each. The [existing workload](../worker/test/dashboard-acceptance.test.mjs) with 10,000 applications and 10,000 leads measured **89.4 ms** p95 for the first page and **93.5 ms** p95 from synthetic receipt commit through worker processing to a digest read. The latter excludes real mail delivery time, idle intervals and browser polling.
- Domain, API, worker and local React builds, TypeScript checks and Git whitespace checks passed. The client bundler reported nonfatal dependency directive warnings. The repository has no configured lint command.

### Readiness after implementation

| Feature | Implemented | Tested | Live verified |
|---|---|---|---|
| LinkedIn discovery | Bounded reader and alerts | Yes | No. Last direct failure was an unclassified layout error. No genuine alert recorded. |
| JobStreet PH discovery | Bounded reader and alerts | Yes | No. Last direct read refused, HTTP 401 or 403. No genuine alert recorded. |
| Background scheduling | Independent due checks and durable suspension | Yes | No successful recurring board reads observed |
| Notification intake | Mail scripts, producer, worker and channel diagnostics | Yes | No confirmed handoff. Mail was closed. |
| Job extraction | Allowed fields only | Yes | No current board sample |
| Duplicate prevention | Canonical IDs, merged observations and unique notices | Yes | Real repeat required |
| CV matching | Discovery policy with 70% floor | Yes | Genuine qualifying posting required |
| AI analysis and search | Consent, adaptive queries, limits and evidence checks | Yes | ChatGPT disconnected during inspection |
| Dashboard synchronization | Filters, ranking, notices and source states | Yes | Real end-to-end timing outstanding |
| Restart recovery | Persistent blocks and leads, fresh AI consent | Yes | No restart of the personal workspace |

Follow the [local runbook](LOCAL_WORKSPACE.md#automatic-discovery) to load the changes and monitor **Dashboard → Discovered jobs**, **AI job search** and **Sources**. The owner handles sign-in and confirms saved searches and Apple Mail rules. A first genuine email can verify one intake method. Verified qualification still requires current evidence of availability. Check each remaining item against the [live criteria](#live-acceptance-for-each-platform) before closing Phase 1. No Phase 2 work is included.

## Overnight Agent

The [overnight extension](OVERNIGHT_AGENT.md) uses the existing direct and alert board sources without adding host permissions. Its time window, cycle history and local opportunities survive a restart. AI sharing still expires with the process. The existing Phase 1 source-specific live checks remain open until observed independently.
