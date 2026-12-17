# Freelancer and Facebook analysis recovery

Approved scope · 17 December 2026

## Specification

The local lead controller shares one ChatGPT connection between two independently consented runs. The first observed Freelancer run stopped after one attempt with zero completions or skips. Its original error was discarded. This amendment to [ChatGPT Plus opportunity analysis](SPECIFICATION.md#chatgpt-plus-opportunity-analysis--17-december-2026) covers generation failures in that flow.

- Allow 120 seconds per lead attempt, including model lookup and response streaming. Keep the current deadline for job search and application drafting.
- Retry a temporary failure once after at least ten seconds if the run has capacity. Count each attempt against consent. Recheck eligibility, version and consent before resending. Never resend after stop, disconnect, replacement or a usage limit. Do not retry permanent rejection, unusable completed content or a database failure.
- Keep existing status counters and terminal states. Add a stoppable `retrying` state and an optional safe failure category for retry or failure. Display the reason and recovery action. Never expose provider text, listing content or database errors in status.
- Preserve prior results, edited drafts, the existing validation and save checks, and the manual start requirement. No persistence or schema change.

## Plan and tasks

1. Classify provider, stream and timeout errors in the existing integration. Recognize plan limits before and during streaming using [OpenAI's error guidance](https://developers.openai.com/siwc/token-sharing-open-source/errors-and-recovery).
2. Track a pending retry in the in-memory batch. Use the shared scheduler and the existing targeted eligibility query. Distinguish read and save failures.
3. Update the lead panel, consent explanation and local guide. Keep the stop control available during backoff.
4. Verify with synthetic streams, a controlled clock and local browser fixtures. Cover caps, recovery, cancellation, eligibility changes, safe errors and draft preservation. Check TypeScript and builds.

## Verification

All 26 selected tests passed without skips on 17 December 2026. The checks comprised 14 recovery cases, 4 lead analysis cases including a loopback API run against disposable PostgreSQL, 3 browser cases and 5 configuration cases. The server build and type check and the local client build with TypeScript passed. No lint command is configured. Provider responses were simulated. The original provider error and live recovery remain unverified.
