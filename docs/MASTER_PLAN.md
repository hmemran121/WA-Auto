# WA-Auto — master plan for the remaining work (excluding Phase C)

2026-12-02 · Baseline: backend 441/441, type-check 54, coverage gate green, WhatsApp 1.34.8 verified live.
Phase C (VPS) stays in `docs/PHASE_C_PLAN.md` and is paused until the VPS exists.

## 0. Already done (not in this plan)

- Product "other names" (aliases) in the product form; AI order drafts match them — `def247d`, `0d741a8`.
- Orders can never be created for a WhatsApp group chat (OrderService + chat order-draft route) — `0d741a8`.
- Live AI settings checked read-only: no "state the total" instructions, no custom instructions — clean.

## 1. Working rules for every step

1. **No behaviour change** unless the step says so. Same routes, events, payloads, return shapes.
2. **Characterise first**: before moving code, make sure a test covers it (add one if not); after the move the
   same tests must pass unchanged.
3. **Small steps, one commit each**, each green on `npm test`, type-check ratchet and `vite build`;
   `npm run test:coverage` stays green. Rollback = `git revert <commit>`.
4. The user's hub + worker run under nodemon: write files atomically, syntax-check, never leave a half-moved
   module on disk.
5. After every phase: a live smoke test with the user's app (send, receive, voice, delete, inbox sync).
6. Update `docs/REMEDIATION_HANDOFF.md` (status table) and tick the step here.

## 2. B-5 (rest): Socket.io hub and background workers out of `server.js`

Today `server.js` is 2,147 lines: app setup, 6 timers / workers, and a 1,135-line `io.on('connection')`
block (lines ~848–1982) with ~45 socket events, including the ~350-line `service_new_message` handler that
also runs the AI auto-reply. Reassigned module state: `waStatus`, `inboxRequestAt`, `inboxCompletedAt`,
`lastInboxChats`, `olderHistoryWindow`, `lastLoggedServiceState`, `lastThreadSyncSec`.
Finding: `service_message_result` is handled twice (main storage + scheduler relay) — intentional, to be
merged into one handler.

| Step | Work | Done when |
|---|---|---|
| **5.1** Hub state | `backend/socket/hub-state.js`: one object for the shared state above plus `mediaRequests`, `deleteRequests`, `dashboardSends`, with getters/setters. `server.js` and `routes/*` read it instead of `getWaStatus` closures. | tests green; no top-level `let` left in server.js |
| **5.2** Workers | `backend/workers/`: `memory-pulse.js`, `outbox-dispatcher.js`, `ai-config-recovery.js`, `ai-retry.js`, `inbox-delta-sync.js`, `chat-reminders.js` (moved from `routes/chat-inbox.js`). Each exports `start(ctx)`; `workers/index.js` starts them once, skipped under `NODE_ENV=test` (one place instead of five). | same timers, same intervals; startup log lists them |
| **5.3** Characterisation tests | Gaps to cover before 5.4: scheduler relay of `service_message_result`, `service_contacts_sync_result`, `service_history_result`, `update_execution_delays`, `restart-service`, `direct_inspect_chat` (superadmin), process relays. | new tests green on today's code |
| **5.4** Hub split | `backend/socket/hub.js` registers the policy, rooms and handler groups **in today's order**: `handlers/status.js` (status, account info, get_status, disconnect), `handlers/incoming.js` (new message, reactions), `handlers/outgoing.js` (created, ack, result — merged — send-message, send-reaction, typing), `handlers/history.js` (fetch-more-history, history result, older history, inbox chats), `handlers/campaign-relay.js` (process_*, scheduler, execution delays, campaign content), `handlers/admin.js` (restart, sync contacts, inspect, sources, contacts sync, media/delete results). | server.js only wires app + routes + hub + workers + listen (**< 400 lines**) |
| **5.5** Auto-reply pipeline | Move the AI auto-reply (cache layers, context, reply, intel sync, AI draft order, auto summary) from `service_new_message` into `core/messaging/auto-reply.js` with unit tests using the fake model (as `chat_workspace.test.js` does). | the handler calls one function; new tests cover: AI paused, handover, cache hit, PLACE_ORDER → draft, group never replied |

Estimate: 2–3 sessions. Risk: event order and the "service socket only" policy — `socket-policy.js` stays the
single gate; `socket_security.test.js` must stay green after each step.

## 3. B-4 (rest): repositories, then remove `db-adapter.js`

Today `db.js` is 4,433 lines with 199 functions in the callback style (`db.run/get/all` with `?`
placeholders) that `core/database/db-adapter.js` (436 lines) translates to PostgreSQL at run time (`?` → `$n`,
`INSERT OR IGNORE/REPLACE`, `strftime`, `datetime('now')`, auto `RETURNING id`, transactions).
Callers: routes 121 uses, server.js 48, vector-service 18, scheduler 15, campaign-service 12, crawler 10,
ai-service 6, others 10. 20 functions have no caller outside db.js (to verify, some may be used inside db.js):
`updateMessageStatus, bulkDeleteMessages, incrementCustomerSpent, updateCustomerSummary,
updateCustomerAIStatus, close, deleteMessage, getDailySentCount, _adjustStockInternal, appendOrderNote,
getPreviousUnpaidOrders, getMergeableCandidates, getTotalSettledByOrder, getOrdersByNoteContent, addOrderLog,
markDebtAsTransferred, appendCustomerNote, cleanupOutbox, getUniqueCustomerNumbersFromOrders,
getCachedAIResponseByIntent`.

| Step | Work | Done when |
|---|---|---|
| **4.1** Dead code | Check each of the 20 for internal use; delete the unused (and tests that only test them). | tests green, list recorded |
| **4.2** Skeleton | `backend/core/repositories/` + a tiny `base.js` (`query`, `withTransaction`, optional `ctx = { tenantId }` defaulting to the single tenant). Conventions: async/await, `$n` params, explicit `RETURNING`, explicit `ON CONFLICT`, PostgreSQL date functions. | one example repo + test |
| **4.3** Port by domain, smallest risk first | For each domain: characterisation tests → port functions 1:1 (same names and result shapes) → `db.js` re-exports them (facade, callers unchanged) → switch callers to the repository. Order: **settings & app_settings → media assets → WhatsApp account → templates → groups → customers → messages / outbox / AI queue → analytics & stats → campaigns & active executions → AI brain (profile, products, categories, knowledge, frontier, intents, AI configs, semantic cache) → finance & procurement (money, last)**. | per domain: no `db.run/get/all` left for it |
| **4.4** Adapter removal | When nothing calls `db.run/get/all`: delete `db-adapter.js`, the `enqueue` mutex in db.js, the `DB_DRIVER` branches in `core/plugins/plugin-service.js`; `db.js` becomes a thin facade or disappears. | `grep "db\.run\|db\.get(\|db\.all("` empty; coverage floor added for `core/repositories/` |

Estimate: 4–5 sessions (finance/procurement and campaigns are the large ones). Risks: dialect rewrites the
adapter did implicitly — list them per function before porting (`grep -n "strftime\|datetime(\|OR IGNORE\|OR
REPLACE\|lastID\|changes"`); money paths (finance, procurement, payments) keep the ledger triggers and get
their own before/after sums test.

## 4. Small follow-ups still open

| # | Item | Proposal |
|---|---|---|
| S1 | Legacy fish orders (pre-B-2) carry the ice-box fee inside `total_amount` with `packaging_charge` 0; editing one at `/manifest` drops the fee | one-off data migration: move the fee into `packaging_charge` for those orders (dry run report first) |
| S2 | `/api/v1/fish/calculate*` previews still add the client's `previousDue` | read the due from the ledger on the server; ignore the client value |
| S3 | `tenant_plugins.tenant_id` is VARCHAR, `tenants.id` UUID | migration to UUID (Phase D prep) |
| S4 | Type-check baseline 54 | fix missing types (`OrderStatus` lacks `'merged'`, …) and lower the ratchet in steps |
| S5 | `real_data_campaign.test.js` quarantined | `scripts/db/clone-prod-to-test.js` (anonymised copy into `*_test`), then un-quarantine |
| S6 | `ContactsView` is the largest page chunk (506 kB) | split its sub-panels with `React.lazy` |
| S7 | `patches/whatsapp-web.js+1.34.8.patch` (upstream #201990) | drop when the next upstream release contains it |
| S8 | Raise coverage floors as tests grow (B-4/B-5 add many) | after each phase |

Known and accepted (no work): Playwright DNS-rebinding window for the superadmin/manager-only scraper;
nginx static-asset headers are part of Phase C-2.

## 5. Order

1. **B-5** (2–3 sessions) — first, because it shrinks server.js and makes every db call site visible by module.
2. **B-4.1–4.2** (1 session), then **B-4.3** domain by domain (3–4 sessions), then **B-4.4** (1 session).
3. Small follow-ups S1–S8 in between, when a step finishes early. S2 and S1 touch money: each with its own test.
4. Phase C when the VPS is ready (the plan above does not block it; B-5 makes the PM2 process layout simpler).

## 6. Progress

- [ ] 5.1 · [ ] 5.2 · [ ] 5.3 · [ ] 5.4 · [ ] 5.5
- [ ] 4.1 · [ ] 4.2 · [ ] 4.3 (settings · media · account · templates · groups · customers · messages ·
  analytics · campaigns · AI brain · finance) · [ ] 4.4
- [ ] S1 · [ ] S2 · [ ] S3 · [ ] S4 · [ ] S5 · [ ] S6 · [ ] S7 · [ ] S8
