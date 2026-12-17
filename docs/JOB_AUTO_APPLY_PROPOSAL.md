# Automatic applications for part-time web development

**Proposed scope. Awaiting implementation approval.** The current [job search design](AI_JOB_SEARCH_PROPOSAL.md) and [portal workflow](SYSTEM_FLOW.md#11-assisted-portal-review) remain in force until the approved changes are verified.

## User experience

Start one bounded run for eligible part-time web developer jobs in the Philippines. Select the rule, CV, approved CV evidence, permitted submission channels and daily limit once. ChatGPT assesses each verified match and writes its cover letter. The application service submits qualifying applications without asking the candidate to review each one. The dashboard shows submitted, skipped, blocked and uncertain outcomes with reasons and a stop control.

Keep the current 70% minimum or a stricter selected rule. Default to at most five applications per local day across both platforms and all delivery methods, subject to lower rule or profile limits. Keep existing run limits. Do not include unrelated jobs, OJT, freelance bids or client messages. Previously saved jobs remain excluded unless separately selected.

## Conditions for submission

1. Require a current verified posting from an enabled source, an explicit part-time schedule, a passing rule, current CV evidence and a positive AI assessment. Reject stale, closed, simulated and duplicate postings. Never treat a search card or sparse notification as sufficient evidence.
2. Validate the letter and answers against the approved evidence. Skip unanswered mandatory questions, unsupported claims and requests for personal declarations, sensitive information, new consent or additional documents. Never invent qualifications, availability, salary expectations or work authorization.
3. For email, reuse existing Auto-Send, live mailbox, verified employer instructions and attachment checks. A portal link alone cannot authorize email. Keep Gmail in fixture mode during verification.
4. For LinkedIn and JobStreet PH, verify access and support for automated submission independently of search access. Enable only a tested, permitted application flow with an exact destination, known fields, approved CV attachment and reliable confirmation. Keep unsupported forms manual. Stop on login, challenges, access denial or unexpected navigation. No unrestricted desktop control or credential handling.
5. Immediately before dispatch, recheck consent, current versions, limits, destination and stop state. Reserve one attempt per opportunity across channels and matching rules. Never reapply or switch channels after a possible submission. Record uncertain attempts for reconciliation and count them against the cap.
6. Record Applied only after verified acceptance. Keep manual portal confirmations separate from automated receipts. A stop prevents new submissions and leaves any in-flight attempt subject to reconciliation.

## Implementation and acceptance

- [ ] Reconcile FR-04, FR-10 and FR-18, the AI run contract, application states, data model and dashboard flow. Document supported operations and access limitations separately for each platform.
- [ ] Implement run consent, evidence checks, shared limits, duplicate protection and stop controls. Preserve existing approval workflows outside the selected run.
- [ ] Verify each adapter against isolated fixtures for success, denied access, layout changes, missing answers, changed CV, cancellation, duplicate requests, restart and ambiguous acceptance. Leave unavailable channels disabled.
- [ ] Test dashboard and tracker outcomes, existing email and manual portal regressions, migrations, types and builds. Record actual platform readiness separately. Do not send real applications as a test.
