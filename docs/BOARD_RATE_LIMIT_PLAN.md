# Job board rate-limit recovery

Approved after LinkedIn returned HTTP 429 during detail reads. An isolated reproduction confirmed that the direct reader drops already validated details when the response carries a retry delay. No live board requests are required for implementation.

## Expected behavior

- Stop the approved board read at the first HTTP 429. Preserve the fully validated observations already read under the current lease and source revision. Apply existing identity, freshness, qualification and cancellation checks. Label a run which saved observations as partial and a run without observations as failed and rate limited.
- Close the affected run and persist a source-specific cooldown. An explicit provider delay sets a minimum. Apply at least one hour on the first 429 and increase the minimum on repeated throttling up to 24 hours. Reset the escalation after a clean completed scan. Keep cooldown separate from source permission and ordinary cadence. A restart, manual schedule change or re-enable does not shorten it.
- Report the saved count, HTTP status and next eligible check. Do not infer a match from a search card or clear a permission block. Keep email alerts and other sources independent.

## Implementation and verification

1. Add isolated regressions for a 429 after a valid posting and a 429 at the first request. Assert exact reads, normalized saved rows, cooldown, and terminal run status.
2. Reuse existing run diagnostics and the transactional discovery path. Add a scoped database migration and surface the cooldown in Jobs sources and run history.
3. Verify scheduling and admission after restart and setting changes, cutoff and expiry, another source staying independent, no additional requests inside cooldown, and a clean completion resetting escalation. Run discovery SQL, browser, type and build checks. Keep real provider acceptance open.

## Local verification

The fixture returned a valid detail and then a 429. The persisted run was partial, preserved the valid detail and made no later requests. A 429 on the index recorded a failure and no saved listings. A restarted worker and a prequeued job respected the cooldown. The other board continued its permitted fixture scan. The previous rate-limit delay also survived migration. See [task evidence](TASKS.md#direct-board-rate-limit-recovery).
