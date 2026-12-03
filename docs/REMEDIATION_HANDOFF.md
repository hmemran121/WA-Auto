# WA-Auto — handoff (rules, status, decisions; ≤ 60 lines)

Start at `docs/NOW.md`. Open work: `docs/plan/`. History: `docs/HISTORY.md` (grep it). VPS: `docs/PHASE_C_PLAN.md`.
Numbers (tests, migrations, baseline): `npm --prefix backend run status` — not stored here, so never stale.

## Ground rules

- Tests only touch `wa_auto_test` (`core/database/test-db-guard.js`; `npm test` rebuilds it from `migrations/`).
- `wa_auto_prod` and `backend/.wwebjs_auth`: read-only unless the user explicitly asks (migrations on the
  local `wa_auto_prod` are run on request). Never start the real WhatsApp worker on your own.
- `npm run db:migrate` targets the DB in `backend/.env` (= `wa_auto_prod`); `down` needs `ALLOW_MIGRATE_DOWN=1`.
- Browser checks: `npm --prefix backend run dev:testdb` (:3001, `wa_auto_test`, no worker) +
  `npm --prefix frontend run dev` (:3000); login `manager@test.local` + fixture password from
  `tests/helpers/auth.js`. Stop them afterwards (the user's app uses the same ports).
- The user's hub + worker run under nodemon: atomic, syntax-checked saves.
- Checkpoint: `npm test`, frontend `typecheck:ratchet` + `vite build`, update `NOW.md` + the plan file,
  commit (never `.claude/`).
- Cheap context: read only the active plan file; grep before reading big files; summarize test output.

## Status

| Area | State |
|---|---|
| Phase 0, A-1…A-9, B-1…B-3, B-6, B-7 | done |
| B-4 SQL layer | partly (PostgreSQL only) → `plan/B4.md` |
| B-5 server.js | partly (16 route modules) → `plan/B5.md` |
| Message section (reliability, team inbox, chat AI, filters, SLA, push/PWA, virtualized chat) | done |
| whatsapp-web.js 1.34.8 + `core/whatsapp/store-compat.js` | done, verified live 2026-12-02 |
| Local `wa_auto_prod` | all migrations applied, ledger live (৳0 start); backup `backend/backups/…20261201_213520.dump` |
| Campaign add-ons (CSV, revenue, hot leads, A/B, send-time, test send, AI offer brief) | done, tested 2026-12-04; migration `1766188800000_campaign_ab` to apply on prod |
| Phase C (VPS) | paused; checklist `plan/rollout.md` |
| Phase D (SaaS) | later |

## Locked decisions

- Single tenant at launch (Fresh Flow BD); `tenant_id` kept for Phase D. Roles via `core/auth/permissions.js`:
  superadmin · manager (+ `chat.assign`) · operator · accountant (no chat).
- One transactional OrderService; append-only `customer_ledger_entries` / `stock_movements`; no new debt
  chains, no `previous_due` writes.
- AI orders are `ai_draft`s: items / qty / address only; catalog prices (aliases match); never totals or
  discounts; a WhatsApp group is never an order customer.
- Campaign sends: unconfirmed is never "sent", never auto-retried, auto-pause.
- Negative stock allowed with a warning; fish stock by gross weight, actual weight adjusts at `/manifest`.
- Operator discount cap min(৳50, 2%); `ledger.adjust` = manager/superadmin with a reason.
- A WhatsApp thread is a conversation, not a customer. Message text kept ≥ 2 years.
- Before any real launch: change the superadmin password (public default).
