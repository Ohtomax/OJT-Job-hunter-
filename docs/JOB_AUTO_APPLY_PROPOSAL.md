# Automatic applications for part-time web development

**Implementation approved on 17 December 2026.** The current [job search design](AI_JOB_SEARCH_PROPOSAL.md) and [portal workflow](SYSTEM_FLOW.md#11-assisted-portal-review) remain in force until the approved changes are verified.

## User experience

Start one bounded run for eligible part-time web developer jobs in the Philippines. Select the rule, CV, approved CV evidence, permitted submission channels and daily limit once. ChatGPT assesses each verified match and writes its cover letter. The application service submits qualifying applications without asking the candidate to review each one. The dashboard shows submitted, skipped, blocked and uncertain outcomes with reasons and a stop control.

Keep the current 70% minimum or a stricter selected rule. Default to at most five applications per local day across both platforms and all delivery methods, subject to lower rule or profile limits. Keep existing run limits. Do not include unrelated jobs, OJT, freelance bids or client messages. Previously saved jobs remain excluded unless separately selected.

## Conditions for submission

Show the current Gmail, licensed-feed and rule prerequisites when Part-time is selected, before sending any brief. Passing setup only permits configuration. Recheck each opportunity for an explicit part-time schedule, compatible PH eligibility, web-development role, and absence of unpaid work or contradictory requirements before automatic email review.

1. Require a current verified posting from an enabled source, an explicit part-time schedule, a passing rule, current CV evidence and a positive AI assessment. Reject stale, closed, simulated and duplicate postings. Never treat a search card or sparse notification as sufficient evidence.
2. Validate the letter and answers against the approved evidence. Skip unanswered mandatory questions, unsupported claims and requests for personal declarations, sensitive information, new consent or additional documents. Never invent qualifications, availability, salary expectations or work authorization.
3. For email, reuse existing Auto-Send, live mailbox, verified employer instructions and attachment checks. A portal link alone cannot authorize email. Keep Gmail in fixture mode during verification.
4. For LinkedIn and JobStreet PH, verify access and support for automated submission independently of search access. Enable only a tested, permitted application flow with an exact destination, known fields, approved CV attachment and reliable confirmation. Keep unsupported forms manual. Stop on login, challenges, access denial or unexpected navigation. No unrestricted desktop control or credential handling.
5. Immediately before dispatch, recheck consent, current versions, limits, destination and stop state. Reserve one attempt per opportunity across channels and matching rules. Never reapply or switch channels after a possible submission. Record uncertain attempts for reconciliation and count them against the cap.
6. Record Applied only after verified acceptance. Keep manual portal confirmations separate from automated receipts. A stop prevents new submissions and leaves any in-flight attempt subject to reconciliation.

## Implementation and acceptance

- [x] Reconcile FR-04, FR-10 and FR-18, the AI run contract, application states, data model and dashboard flow. Document supported operations and access limitations separately for each platform.
- [x] Implement run consent, evidence checks, shared limits, duplicate protection and stop controls. Preserve existing approval workflows outside the selected run.
- [x] Verify supported delivery and manual fallback against isolated fixtures for success, denied access, layout changes, missing answers, changed CV, cancellation, duplicate requests, restart and ambiguous acceptance. Leave unavailable channels disabled.
- [x] Test dashboard and tracker outcomes, existing email and manual portal regressions, migrations, types and builds. Record actual platform readiness separately. Do not send real applications as a test.

## Verified channel boundaries

LinkedIn returned a rate limit on public search and JobStreet PH denied the public request. Neither currently supplies a verified candidate submission flow. [LinkedIn Apply Connect](https://learn.microsoft.com/en-us/linkedin/talent/apply-connect?view=li-lts-2025-06) and [SEEK Optimised Apply](https://developer.seek.com/use-cases/application-export) document employer integrations for receiving applications. Neither establishes a candidate submission endpoint for this workspace. Treat both portals as unsupported and keep their drafts available. Do not collect login details, infer recipients from the public page or claim a portal receipt.

The automatic channel accepts verified direct employer email instructions from current licensed LinkedIn and JobStreet listings. It watches incoming matches from the existing scheduler for 1–24 hours, independently of ChatGPT web search. End the run on stop, disconnect, expiry, or exhaustion of analyses after queued work settles. No carry-over to a later run.

### Phase 1 boundary · 18 December 2026

The [Phase 2 exception](PHASE_2_JOB_ASSISTANT.md) permits local cover letters for supported recommendations under explicit preparation consent. Neither the letter nor a Chrome handoff qualifies a posting for the licensed email run.

New LinkedIn and JobStreet public page and Mail observations belong to [discovery only](PHASE_1_JOB_DISCOVERY.md). Do not create an application, tailor, enqueue email, upload files or invoke a portal from these items. The discovery agent has no sending option. This supersedes earlier expectations of portal-ready drafts for these four sources. Existing licensed and manual workflows keep their own independent gates.
