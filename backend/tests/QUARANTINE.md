# Test quarantine

`npm test` skips the suites below so it stays a trustworthy green baseline. They are **not** deleted
or weakened: run them with `npm run test:quarantine` (always against the isolated `*_test` DB).
A suite leaves this list only when the finding next to it is fixed and the suite passes unchanged.

| Suite | Why it fails today | Exit criteria |
|---|---|---|
| `tests/flows/real_data_campaign.test.js` | Expects real production rows (group id 3, specific template ids). By design (QA_STRICT_MODE §3.2) it needs a `*_test` **clone** of real data, which the empty test DB does not have. | A clone script (`*_test` target only) or fixtures for those ids. |

## Known divergences inside active suites (`test.failing`)

None. `oms_integrity` Scenarios B and C were rewritten against the customer ledger in Phase B-2
(previous debt lives in the ledger; cancelling a newer order reverses only that order).

Also note: `oms_production_integrity` records several results in a report (OS temp dir) instead of
asserting them. Its "Debt Chain › Reversion Traversal" row currently logs FAIL without failing the
test. Strengthen it into real assertions in Phase B-6.

## History

- **Phase A slice 1:** `oms_integrity`, `oms_merge_payment`, `oms_production_integrity` left quarantine
  after C-9 (transaction routing), the OMS merge `oldItems` fix, JSONB parsing and NUMERIC stock.
  They used to hang 30 s per test on locks held by leaked transactions; the three suites now run in ~15 s.
- **A-8:** `oms_merge_payment` is no longer `test.failing`. The "lost merge payment" was the test's own
  request: it sent `amount`, which the old payment route ignored (it only read `amount_paid`), so no
  payment was ever made. The merge carries payments correctly once one is actually recorded.

## Never run under Jest (excluded permanently, not quarantined)

| File | Why |
|---|---|
| `tests/integration/unified_tracker.test.js` | Not a Jest test: on import it POSTs `/api/campaigns/run-instant` to the **live** server at `http://localhost:3001`, which would launch a real instant campaign if the dev server and WhatsApp session were running. Run manually only, against a disposable setup. Second safety layer: the script does nothing when `JEST_WORKER_ID` is set. |
- **B-2:** `oms_integrity` A/B/C rewritten for the OrderService rules (add into the open order, no debt
  chains, ledger balances); no `test.failing` tests remain.
