# Overnight AI Agent

Approved for local implementation. Live reads and an eight-hour Mac run require a separately confirmed test window and permitted source methods.

## Contract

- Schedule one workspace run from AI job search. Start immediately and check at configurable intervals for up to 24 hours, with an eight-hour and 60-minute default. Use the existing scheduler's independently enabled LinkedIn, JobStreet PH, and Freelancer channels. Selecting a platform in this run does not enable an adapter, reset a suspension, or change its cadence. Employer-site search and Facebook are outside this release.
- Keep existing discovery-only matching, canonical posting identity, the saved job rule, the 70% floor or stricter saved minimum, and independent Freelancer filters. Keep freelance priority and qualitative AI fit. A percentage for freelance is outside the approved defaults.
- Pin the active CV, job rule, freelance preference and selected ready source revisions. Persist run timing, work claims, budgets, safe stage outcomes and record references. Keep selected CV excerpts and skill labels in memory. Local reporting continues without AI. Reconnection after restart or disconnection requires explicit confirmation of the same selection before another cloud call.
- AI can prioritize technology and role terms from the approved catalog using previous cycles. Fixed board queries, automatic intake and source permissions remain owned by the existing discovery workers. Process only matches from the selected source scopes. Use at most eight planning attempts and 30 assessment attempts per run including retries. The currently approved scope has no additional employer web searches.
- Reuse job assessment, letter preparation and Freelancer proposal suggestions. Require a verified, current posting for AI preparation. Keep local match decisions, alert leads and live verified openings distinct. Preserve review and exact-job Chrome handoff. An overnight run cannot create an application, dispatch, upload, submit a bid or contact anyone.
- Preserve the report when the API restarts. Mark abandoned cycles interrupted after their lease and admit at most one overdue cycle. Pause, Stop, source revision changes and expiry fence unfinished writes. Report shared source activity in the run window without claiming that an hourly check forced a new scan or that an empty check verified a source.

## Implementation sequence

1. Add owner-scoped PostgreSQL run, cycle and result references and verify scheduling and ownership. Reuse existing source status and the bounded adapters.
2. Connect configured-source observations, local matching and consented AI planning and draft preparation. Verify that provider errors stay within the run budget and that outbound application paths are unreachable.
3. Present setup, current activity, run controls, source readiness and report history in AI job search. Verify exact-posting links, drafts and degraded states.
4. Run isolated automated checks and a simulated night. Record live proof separately in TASKS.md after the authorized Mac run.

## Current source and provider limits

- The existing fixed queries and scheduled readers perform acquisition. AI changes the order in which current opportunities are researched and assessed through the local pipeline. The older employer web-search flow stays separate. This release does not drive the user's Chrome profile or issue new board search URLs.
- LinkedIn and JobStreet have separately gated live alerts and direct readers. Freelancer has a scoped public category reader. The newsletter parser is currently registered only as a simulation. Verify a genuine authorized newsletter format and intake before adding a live channel.
- Only an explicitly open Freelancer card qualifies for automated preparation, and the platform's live markup still needs verification. No inference uses a status guessed from a description, an alert, or a project with unknown availability. If a newer category result lacks the previously verified observation, show the earlier result as an unverified lead while it remains fresh.
- Job screening suggestions reuse a validated résumé excerpt when an explicit supported skill question appears in the verified posting. Leave hours, work authorization, compensation and other personal declarations for the user. Freelance suggestions stay separate from user-edited drafts.
- Reports display current eligible items against the retained run references. They can change when source permissions, listing age, CV evidence or preferences change. Historical source checks and cycle counts remain recorded. Current results are bounded to 200 matched records and 100 scoped alert previews per report.

## Local evidence

Isolated verification covered a completed eight-cycle simulation, an interrupted cycle, one overdue recovery check, an API restart requiring fresh AI consent, scoped alert previews, a blocked board, current and unverified project observations, withdrawal during an in-flight AI call and zero application or dispatch writes. The browser fixture exercised setup, pause and resume controls, source health and report links. See [the verification record](TASKS.md#overnight-ai-agent). The real account, source reads and overnight Mac run remain pending.
