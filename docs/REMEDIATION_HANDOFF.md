# WA-Auto — handoff (short)

Branch `chore/phase0-safety-rails` · 2026-12-02 · backend **441/441 (42 suites)** · frontend type-check
ratchet **54** (never raise) · `vite build` OK · `npm run test:coverage` passes.

Read this first. Open work: **`docs/MASTER_PLAN.md`**. Full history of every finished checkpoint (commit by
commit, with the reasons): `docs/archive/REMEDIATION_HISTORY_2026-12.md`. VPS plan: `docs/PHASE_C_PLAN.md`.

---

## 1. Ground rules

- Tests only touch `wa_auto_test` (`core/database/test-db-guard.js`; `npm test` rebuilds it from `backend/migrations/`).
- `wa_auto_prod` and `backend/.wwebjs_auth`: read-only checks only, unless the user explicitly asks
  (migrations on the local `wa_auto_prod` have been run on the user's request each time). Never start the
  real WhatsApp worker on your own.
- `npm run db:migrate` targets the DB in `backend/.env` (= `wa_auto_prod`). `down` needs `ALLOW_MIGRATE_DOWN=1`.
- Browser checks: `npm --prefix backend run dev:testdb` (hub :3001 on `wa_auto_test`, no worker) +
  `npm --prefix frontend run dev` (:3000); test login `manager@test.local` / test fixture password from
  `tests/helpers/auth.js`. Stop them afterwards — the user's own app uses the same ports.
- The user's hub + worker run under nodemon: save backend files atomically and syntax-checked.
- Each checkpoint: `npm test`, frontend `npm run typecheck:ratchet` + `vite build`, update this file, commit
  (never commit `.claude/`).

## 2. Status

| Phase | State |
|---|---|
| 0 Safety rails | done |
| A Security & correctness (A-1 … A-9) | done |
| B-1 … B-3 Ledger, OrderService, AI drafts | done (signed off) |
| B-4 SQL layer | **partly**: PostgreSQL only, `sqlite3` + dead code gone. Repositories + `db-adapter.js` removal → master plan |
| B-5 server.js split | **partly**: 16 route modules in `backend/routes/`. Socket hub + workers → master plan |
| B-6 Coverage gate, code-splitting | done |
| B-7 Cleanup | done |
| Message section (reliability, team inbox, chat AI, saved filters, SLA, push/PWA, virtualized chat) | done |
| whatsapp-web.js 1.34.8 + `window.Store` compat (`core/whatsapp/store-compat.js`) | done, **verified live 2026-12-02** (READY) |
| C VPS go-live | **paused** until the VPS exists (`docs/PHASE_C_PLAN.md`) |
| D SaaS | later |

## 3. Locked decisions (unchanged; details in the archive)

- Single tenant at launch (Fresh Flow BD), `tenant_id` kept for Phase D. Roles via `core/auth/permissions.js`:
  superadmin · manager (+ `chat.assign`) · operator · accountant (no chat).
- One transactional OrderService; append-only `customer_ledger_entries` / `stock_movements`; no new debt
  chains, no `previous_due` writes.
- AI orders are `ai_draft`s: AI gives items / qty / address only; prices from the catalog (aliases match
  too); never totals or discounts; a WhatsApp group is never an order customer.
- Campaign sends: unconfirmed is never "sent", never auto-retried, auto-pause.
- Negative stock allowed with a warning; fish stock by gross weight, actual weight adjusts at `/manifest`.
- Operator discount cap min(৳50, 2%); `ledger.adjust` = manager/superadmin with a reason.
- A WhatsApp thread is a conversation, not a customer. Message text kept ≥ 2 years.

## 4. Local `wa_auto_prod` (Windows, manual testing)

All 16 migrations applied (last: `1765670400000_crawler_frontier_unique`, 2026-12-02). Ledger live with a ৳0
start. Backup before the first reset: `backend/backups/wa_auto_prod_before_local_reset_20261201_213520.dump`.
Before any real launch: change the superadmin password (public default), keep the rotated JWT secrets.

## 5. Rollout essentials (VPS, with Phase C)

Backup → `db:migrate -- up 1 --fake` then `up` → ledger cutover (`scripts/ledger/cutover.js`, dry run first)
→ rotate secrets, remove `SUPERADMIN_INITIAL_PASSWORD` → deploy hub + worker together → nginx `/uploads`
proxied, CSP checked → optional `WEB_PUSH_*` env (otherwise VAPID keys are generated into `app_settings`).
Step-by-step list and user-visible behaviour changes: archive §4.
