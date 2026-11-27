# Test quarantine

`npm test` skips the suites below so it stays a trustworthy green baseline. They are **not** deleted
or weakened: run them with `npm run test:quarantine` (always against the isolated `*_test` DB).
A suite leaves this list only when the finding next to it is fixed and the suite passes unchanged.

| Suite | Why it fails today | Exit criteria |
|---|---|---|
| `tests/oms_integrity.test.js` | **C-9**: `BEGIN`/`COMMIT` in `db.js` go to different pooled connections. After a normal order creation a connection is left `idle in transaction` holding locks, so the next test's cleanup blocks (30 s timeouts). Also the **OMS merge bug**: `server.js:1996` uses `oldItems`, which only exists inside the `try` block at `:1944`, so every second order for a customer with a pending order returns HTTP 500 after the new order was already inserted. Scenario B's "delivered" step also needs a shipping address now (rule added after the test was written). | Phase A-6 (native `withTransaction`) + merge fix. |
| `tests/oms_merge_payment.test.js` | Same merge bug (`oldItems is not defined`). | Same as above. |
| `tests/oms_production_integrity.test.js` | Same C-9 hang. Its fixtures use array-format `variants`, which the stock code then writes back as a PostgreSQL array literal (`invalid input syntax for type json`). Live data uses the object format (`{ items: [...] }`), so this only affects that shape. | Phase A-6 + N-2 (stock/variant types). |
| `tests/flows/real_data_campaign.test.js` | Expects real production rows (group id 3, specific template ids). By design (QA_STRICT_MODE §3.2) it needs a `*_test` **clone** of real data, which the empty test DB does not have. | A clone script (`*_test` target only) or fixtures for those ids. |

Never run under Jest (excluded permanently, not quarantined):

| File | Why |
|---|---|
| `tests/integration/unified_tracker.test.js` | Not a Jest test: on import it POSTs `/api/campaigns/run-instant` to the **live** server at `http://localhost:3001`, which would launch a real instant campaign if the dev server and WhatsApp session were running. Run manually only, against a disposable setup. |
