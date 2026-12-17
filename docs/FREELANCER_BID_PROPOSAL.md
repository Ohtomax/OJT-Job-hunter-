# Freelancer alerts and automatic bidding

Proposed for approval · 17 December 2026

## Scope and decisions

Freelancer Hunter already matches website projects, drafts proposals and tracks manually reported bids. The public category adapter currently omits posting time and average bids. Newsletter intake has synthetic coverage only. The current [specification](SPECIFICATION.md#approved-local-project-and-group-page-scans--17-december-2026) authorizes a scoped page read and excludes account actions. This proposal affects Freelancer only.

Proposed defaults are a 24-hour publication window and half the displayed average competing bid. Confirm this interpretation, minimum acceptable prices, delivery terms and a daily bid cap before enabling automatic submission. Keep submission off by default.

## Requirements

1. Reuse the scheduled category scan and permitted Freelancer newsletter intake. Validate live newsletter parsing against a redacted sample before enabling that source. Deduplicate by project identity across sources. Rank eligible matches newest first. Do not infer publication time from receipt or scan time.
2. Keep competitor pricing separate from the buyer's budget. Record the average, currency, fixed or hourly basis, source and observation time. Compute half using exact decimal arithmetic. For example, a USD 200 average yields USD 100. If the exact half cannot be represented, the average is stale or missing, currencies or billing bases differ, or the amount violates a floor or platform rule, flag for review. Never substitute a budget or silently raise the bid.
3. Prepare a project-specific proposal using existing matching and draft controls. Preserve manual edits. Use only approved skills and delivery terms. Keep newsletter content outside the existing ChatGPT consent for public page excerpts. Include the message in the bid. Separate chat requires an eligible conversation and separately defined reply rules.
4. Before any automatic submission, require express Freelancer authorization covering the action and a permitted integration consistent with workspace restrictions. Recheck the project is open, publication age, current average, price, eligibility, delivery terms, daily cap, remaining bids, pause state and prior submissions. No paid upgrades. Require a stable project ID. Reserve one submission per workspace and project atomically. Record confirmed bids in Bidding Tracker. Block retries on uncertain outcomes pending reconciliation.
5. Show the calculation, source time, proposal, review reasons and submission status. Retain manual review, pause and stop controls. No account access, external bid or message is part of this specification phase.

## Implementation plan and tasks

- **Intake** — Extend the source adapters, storage and lead queries for trustworthy timestamps and separate competitor pricing. Test duplicate, stale, missing and ambiguous observations.
- **Pricing and review** — Add a deterministic calculator and review controls to Bid Proposals. Test fixed and hourly projects, precision, minimums, budgets and draft preservation.
- **Submission** — After authorization and account integration constraints are resolved, add opt-in, limits, final checks and tracker updates. Verify cancellation, concurrency, rejection and unknown outcomes with simulated submissions.
- **Verification** — Run relevant worker, database, API and browser tests, type checks and builds. Report live coverage separately.

The [Freelancer User Agreement](https://www.freelancer.com/about/terms) covers automated access. The [bidding FAQ](https://www.freelancer.com/faq/topic.php?id=5) describes proposal requirements. The [messaging guide](https://www.freelancer.com/support/freelancer/project/messaging-on-projects) explains when bidders can reply.
