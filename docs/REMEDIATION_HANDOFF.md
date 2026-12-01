# WA-Auto remediation — living handoff

Branch: `chore/phase0-safety-rails` · Last updated: 2026-12-02 · Backend tests: **422/422 (39 suites)** ·
Frontend: type-check ratchet **54 errors** (baseline, never raise), `vite build` OK.

Read this first when resuming. It records what is done, what was decided, what must happen at rollout,
and what is left. Keep it current at every checkpoint.

---

## 1. Ground rules (unchanged since Phase 0)

- **Tests only touch `wa_auto_test`.** `core/database/test-db-guard.js` makes `db-pg.js` refuse any
  non-`*_test` DB under Jest. `npm test` rebuilds `wa_auto_test` from `backend/migrations/` + fixtures.
- **Never touch the live DB (`wa_auto_prod`) or `backend/.wwebjs_auth`.** Read-only checks only
  (`SET default_transaction_read_only = on`). Never start the real WhatsApp worker.
- `npm run db:migrate` targets the DB in `backend/.env` (= live). Only run it with an explicit
  `PG_DATABASE=wa_auto_test` during development. `down` is blocked unless `ALLOW_MIGRATE_DOWN=1`.
- Dev preview against the test DB: `cd backend && npm run dev:testdb` (`scripts/dev/start-backend-testdb.js`: hub on :3001 against `PG_TEST_DATABASE`, refuses any non-`*_test` DB, no WhatsApp worker) + `npm --prefix frontend run dev`. The local `.claude/launch.json` (`backend-testdb`, `frontend`) calls the same npm script and stays uncommitted.
- Verify at each checkpoint: `npm test` (backend), `npm run typecheck:ratchet` + `vite build` (frontend).
- Quarantine / known failures: `backend/tests/QUARANTINE.md`.

## 2. Completed checkpoints

| Commit | Slice | Summary |
|---|---|---|
| `54a7455` | Phase 0 | Test-DB guard, `node-pg-migrate` baseline (identical to live schema), quarantine, CI (`.github/workflows/ci.yml`), frontend tsconfig + type-check ratchet |
| `576c1a2` | A slice 1 | Real PG transactions through the adapter (C-9), NUMERIC stock/totals (N-2/N-3), explicit upserts (C-10), SQLite date translation (I-5), JSONB parsing, OMS merge `oldItems` fix |
| `b830f68` | A-1 | Same-origin frontend: 216 hardcoded `localhost:3001` URLs → `apiFetch` + relative paths, `/api/*` aliases for legacy routes, single shared socket, Vite proxy |
| `caa471b` | A-2 + A-3 | HttpOnly cookie sessions, rotating refresh tokens with reuse detection, CSRF header, login rate limit; permission map + default-deny route gate for all 195 routes (C-5/C-6/C-7 fixed) |
| `9111f12` | A-4 | Authenticated Socket.io (user cookie / worker service token), origin check, per-event policy, worker-only commands; fish memos sent `message` instead of `text` (fixed) |
| `3351a90` | A-5 | Media paths confined to `uploads/` (C-3), server-generated filenames (C-4), upload allowlist + size limit (C-8), authenticated `/uploads` + safe headers, nginx proxies `/uploads` |
| `6ce74b1` | A-7 | Order-independent sent-message storage (unique `whatsapp_id`, forward-only status, correlation ids), honest campaign timeouts (C-12) with auto-pause, in-flight crash markers, pause no longer wipes progress, I-4 |
| `c655f2a` | A-8 | Payment idempotency: `core/payments/payment-service.js` (one PG transaction, order + chain head `FOR UPDATE`), `idempotency_key` UNIQUE, `created_by`, `kind` (payment/adjustment/linked/transfer), corrections need `ledger.adjust` + `reason` (DB CHECK); route takes `amount` = money received (legacy absolute `amount_paid` still works, diff computed under the lock); stale lower totals no longer silently overwrite `amount_paid`; `/api/ai-brain/orders/:id/payment` uses the same service; UI sends one key per collect intent and disables the button while in flight |
| `6078850` | A-9 | Hardening: SSRF guard `core/net/ssrf-guard.js` (http/https only, no credentials, every resolved address public, enforced again at connect time by the agents incl. redirects and IP literals; Playwright checks every request via `context.route`; scrape route + crawler start URL + profile `main_website_url` validated) (I-9) · template preview escapes before formatting (`frontend/src/utils/whatsappPreview.ts`) + CSP in `deploy/nginx.conf` (I-12) · 500 bodies replaced by a generic message + `requestId`, full detail logged (`core/http/error-responses.js`, final error middleware) (I-15) · `uncaughtException` → log, best-effort cleanup (worker closes Chromium), `exit(1)`; PM2 `exp_backoff_restart_delay` · frontend `geminiService.ts` / `@google/genai` / `VITE_AI_API_KEY` removed, AI generator uses `POST /api/ai/generate` |
| `288050e` | B-1a | Append-only `customer_ledger_entries` + `stock_movements` (UPDATE/DELETE blocked by trigger, `source_key` UNIQUE for idempotent posting, reason required on adjustments, views `customer_ledger_balances` / `stock_levels`). **Nothing reads or writes them yet.** Read-only opening-balance reconcile: `core/ledger/opening-balance.js` + `scripts/reports/opening-balance-reconcile.js` (REPEATABLE READ READ ONLY, rolled back; reports go to git-ignored `backend/reports/`, numbers masked in the .md) |
| `113e456` | B-1b | Ledger live via triggers (migration `1764720000000_ledger_posting`): order charge follows `total − due_added` (0 when cancelled/returned/merged/ai_draft, difference posted on any change), `order_payments` kind payment/adjustment → credit (linked/transfer post nothing), catalog stock changes → `stock_movements` per variant. Gated by `ledger_state`; `core/ledger/cutover.js` + `scripts/ledger/cutover.js` (dry run unless `--apply`, `--db` required) cleans up, aligns product stock to variants, posts openings with the report's code, sets `orders.ledger_baseline`, verifies sums. Customer list, contact profile and fish dues read the ledger once live. Fish order down payment is now an `order_payments` row; legacy transfer/linked inserts tagged; fish dues book now lists OMS-created (NULL-tenant) customers |
| `f20cb91` | B-2 | Unified `core/orders/order-service.js` for OMS + fish (one transaction, rows locked): create (idempotent `idempotency_key`), status, manifest. **No new debt chains** (`due_added` 0), **no `previous_due` writes** (create, status, payments); a new order to the same open address is **added into that order** (same number) instead of merge+transfer; legacy merged ancestors can still be re-activated on cancel. Server pricing via new numeric `unit_price` (derived from plain price strings, strings untouched; operators get catalog price, managers may override, logged). Stock movements labelled `order_deduct` / `order_return` / `weight_adjustment` / `purchase`; fish stock by gross weight at creation, actual weight at `/manifest` gives a `weight_adjustment` in stock and ledger. Bangla memo from the ledger (`core/orders/memo.js`: today's total, previous due/credit, paid, total due; `GET /api/oms/orders/:id/memo` preview), financial timeline + DNA due from the ledger with running balance. `orders.packaging_charge` + `order_source` columns |
| `11dd3d6` | B-3 | AI orders are drafts: the auto-reply hook calls `core/orders/ai-draft.js` instead of the legacy `db.addOrder`. Only items / quantities / address are taken from the AI (prices, totals, discounts and delivery from the LLM are dropped); items are matched to the catalog by name (Bangla/English, kg / gram / piece; an LLM product id is used only if its name matches; ambiguous names are not guessed) and priced by OrderService. Status `ai_draft`: no stock, no ledger. `orders.source_message_id` UNIQUE (one draft per WhatsApp message, also under retries / concurrency), `needs_review` when an item has no match/price. The customer gets a fixed Bangla reply listing what was understood, never a total. Staff confirm via `POST /api/oms/orders/:id/confirm-draft` (optional items / delivery / discount edits, then pending = stock + ledger) or cancel; drafts cannot skip to processing/shipped. Prompt: extraction schema without money, fixed ORDER MONEY RULE, quantity questions answered with unit rates only. `POST /api/ai-brain/orders` now uses OrderService. OMS UI: AI Drafts filter, Confirm / Reject. Type-check baseline 60 to 54 |
| `26fa62c` | UX | Sidebar shows only the sections a role may use (`frontend/src/navPermissions.ts` mirrors the backend route rules; header Settings button and the active tab follow it); app-level campaign/message loads skipped for roles without access (no 403 noise). Checked in the browser on the test DB: operator 9 sections, accountant 8, superadmin all 19 |
| `f8decf2` | WhatsApp sources | Hybrid on/off for groups / status / channels / broadcast (Settings > WhatsApp Sources; migration `1765065600000_whatsapp_sources`). Groups: off / selected (per-group switch, new groups OFF) / all; per-group media switch (default off); status, channels, broadcast off by default. The worker drops switched-off sources **before** media download (`core/messaging/source-policy.js`, policy pushed by the hub); the hub re-checks. Group chats are stored as `messages.chat_kind='group'` with `sender_number/sender_name` (known customers marked), never as customers; the AI never replies in groups; staff replies go to the group jid. Data fix: group ids saved as customers before are converted (groups registered OFF, fake customers removed). Also: watchdog starts on `ready` (was restarted by every history fetch), readable media errors, one inbox sync at a time (UI + auto-request on ready used to double it), group history opens the group itself |
| `fd82579` | Chat sync fixes | Inbox sync recognises groups by jid (`c.isGroup` is unreliable; it had re-created 4 group customers); `syncCustomer`/`addMessage` refuse group ids and non-numbers; migration `1765152000000_contact_cleanup` removes those rows and junk (`''`/`'0'` customers, a base64 thumbnail stored as text); media thumbnails in `body` are never stored as text. Inbox: in-flight guard + 60 s cooldown with cached answer (manual Sync forces). Manual **"📱 ফোন থেকে পুরোনো মেসেজ আনুন"** (WhatsApp on-demand history sync, best effort; 1/min per chat, 10/hour, `chat.view`); history import limited to the 2-year retention window; load errors no longer swallowed. LID jid cache (6 h), one log line per worker state, 5-min summary of filtered sources, Vite on localhost unless `VITE_HOST`, nodemon ignores reports/backups/tests/coverage |
| `8f22ca4` | Conversation inbox | `conversations` table (migration `1765238400000_conversations`), one row per chat, separate from messages: filled by the WhatsApp thread index (ALL 1:1 chats sorted by activity, real jid kept; was the first 80 in store order) and by a trigger on every message insert (preview, direction, live unread). `GET /api/conversations` (newest first, keyset cursor in µs, server search, 50/page) + `POST /api/conversations/:key/read`; the Messages list uses it with infinite scroll (was built from the latest 500 messages, so most threads never appeared and old chats dropped out). Thread sync never creates customers (real incoming messages still do). Full sync on ready / manual Sync, delta every 10 min |
| `fc0fd0e` | Voice/media fixes | Sending media/voice failed ("Data passed to getter must include an id property"): backported the whatsapp-web.js v1.34.8 media fix as `backend/patches/whatsapp-web.js+1.34.6.patch`, applied by `postinstall: patch-package` (also carries the old runtime Store.js setPushname rewrite, which is removed from the worker). Receiving media failed (`r`): worker downloads via current WhatsApp Web (`msg.downloadMedia` + in-memory blob cache, as v1.34.8), library path as fallback, 25 MB cap. Earlier messages load via `WAWebChatLoadMessages.loadEarlierMsgs({ chat })` first. `media_assets` insert returns `hash` (table has no id; the adapter's `RETURNING id` made every incoming-media dedupe fail) |
| `c9c5059` | Incoming media + own-number fix | Root cause of every failed incoming download ("r"): whatsapp-web.js 1.34.6 reads `msg.id._serialized`, which current WhatsApp Web no longer provides, so media was looked up with an undefined id. The worker now finds the message by stanza id (chat messages, then the message store), downloads via WhatsApp's own `downloadMedia` + blob cache, and logs a real reason. Verified live: an incoming voice note was stored as `audio/ogg` (msg #240). Sent messages were resolved to the account's OWN number (`msg.getContact()` is the author); the recipient is now resolved without it and a LID never maps to the own number |
| `2792744` | Old data fix: full message ids + media re-download | whatsapp-web.js 1.34.6 got no `msg.id._serialized`, so sent messages were stored with bare stanza ids (ACKs missed, history duplicated them, some landed under the own number). `core/messaging/wa-ids.js` builds WhatsApp's own id `fromMe_remote_stanza[_participant]` (used everywhere in the worker). Media that fails live is stored as a placeholder (`media_type`, no file) and staff can press "⬇️ মিডিয়া ডাউনলোড করুন": `POST /api/messages/:id/download-media` (chat.view) → worker `service_download_media` → file saved, row updated, `message_media_updated` pushed. Migration `1765324800000_message_id_cleanup` (data-only) drops bare-id twins (keeping their file) and moves misfiled direct messages to the chat named by their id. Tests: `wa_ids.test.js`, `old_media_data_fix.test.js` |
| `a481cd1` | Message section Phase 1 (reliability) | Dashboard sends show at once as pending (⏱) and are matched by a browser `correlationId`; a send that cannot go out (worker down / WhatsApp not ready / worker error) is stored as status `failed` with `metadata.error` (the old `error: <text>` status overflowed VARCHAR(30), so failures were often not stored) and shown ❌ with "আবার পাঠান" (`retryOf` replaces the failed copy); no answer in 60 s / 150 s (media) → "unconfirmed" ⚠️, never a tick. "Delete for everyone" used `io.on('service_delete_result')`, which never fires for socket events, so every delete timed out: now a per-id waiter on the worker socket; the worker revokes by our full/stanza id and reports WhatsApp's refusal (time limit / not ours) instead of deleting only locally. A second `/api/messages/bulk-delete` handler shadowed the WhatsApp bulk delete (400 for `whatsappIds`): fixed. Every deletion keeps a copy in `message_deletions` (who/when/why). Live chat events go only to the `chat-viewers` room (`chat.view`); accountants used to receive every conversation. Frontend: exact tick matching (fuzzy `includes()` hit other group messages), a customer's repeated text is no longer hidden as a duplicate, bulk-delete `id: null` no longer crashes the socket handler. Tests: `chat_reliability.test.js` |
| `5a5fa3a` | Attachment sends confirmed + photo/video thumbnails | Live test: photos were sent but stayed ⏱ and then "unconfirmed". After `client.sendMessage` the worker awaited `sentMsg.getContact()`, which hangs for media on current WhatsApp Web, so `service_message_result` was never emitted. For our own messages that call returns US (the author), so it is removed from all four send paths (it could also have renamed the customer to our own name). Chat: photos and videos show as same-size 260×200 thumbnails; click opens a full-screen viewer (Esc closes) |
| `0ef1770` | Message section Phase 2 (team inbox) + Phase 3 (chat AI) | Migration `1765497600000_chat_workspace`: `conversations.assigned_to/assigned_at/snoozed_until/snooze_note/snoozed_by/ai_summary/ai_summary_at`, table `chat_notes`, optional pg_trgm index on `messages.text`. New permission `chat.assign` (managers): staff can only take an unassigned chat or release their own. Inbox filters `all/unread/mine/unassigned/waiting/groups/snoozed` (`GET /api/conversations?filter=`; snoozed chats hidden elsewhere). Notes (`/api/conversations/:key/notes`, `DELETE /api/chat-notes/:id`), follow-up reminders (`PUT …/snooze`, 30 s ticker → `chat_reminder_due`; a new customer message wakes the chat), message search (`GET /api/messages/search`), "X is typing" between staff (`chat-typing` → `agent_typing`, chat room only), drafts per chat (localStorage), better chat-list dates. Chat AI, all on demand via `ai-service.executeAITask` (Gemini, key failover + cost log): reply suggestions (`…/ai/suggest`, facts only from business context), summary (`…/ai/summary`, stored), voice → text (`POST /api/messages/:id/transcribe`, Gemini reads the audio; stored in `messages.metadata.transcript`), order draft from the chat (`…/ai/order-draft`, B-3 rules: catalog prices, `ai_draft`, idempotent per last message). `conversations.listConversations` falls back to the old query until the migration exists. Tests: `chat_workspace.test.js` (fake model) |

Migrations on the branch (apply in order): `1764201600000_baseline` · `1764288000000_numeric_stock_and_order_totals` ·
`1764374400000_user_sessions_rotation` · `1764460800000_messaging_integrity` · `1764547200000_payment_idempotency` · `1764633600000_ledger_and_stock_movements` · `1764720000000_ledger_posting` · `1764806400000_order_service` · `1764892800000_ai_draft_orders` · `1765065600000_whatsapp_sources` · `1765152000000_contact_cleanup` · `1765238400000_conversations`.

## 3. Locked decisions

**Q1–Q8 (architecture)**
1. **Launch single-tenant** (Fresh Flow BD) with real auth; keep `tenant_id` columns and tenant-ready code paths. Multi-WhatsApp sessions and composite `(tenant_id, number)` uniqueness are Phase D.
2. **Roles via a permission map** (`backend/core/auth/permissions.js`), not role arrays: superadmin (everything incl. AI keys, plugins, managers) · manager (daily ops, creates operator/accountant only) · operator (inbox, contacts view/edit, create/fulfil orders, view templates/catalog) · accountant (payments, dues ledger, purchases, suppliers, finance; no chat/campaigns).
3. **One transactional OrderService** for fish + OMS; `fish-service.js` keeps only math/memos; append-only `customer_ledger_entries` and `stock_movements` (Phase B).
4. **AI orders are drafts** (`ai_draft`): LLM extracts items/qty/address only; prices computed server-side from the catalog; no LLM discounts; AI replies never state totals.
5. **Campaign timeouts:** unconfirmed (never "sent"), never auto-retried, auto-pause on 3 in a row / >20% of last 20 / WhatsApp not ready. *(Done in A-7.)*
6. **Retention & backups:** keep orders/payments/ledger forever; message text ≥ 2 years; protect order/payment media forever, purge other media after 60–90 days; purge only behind a summary watermark; daily encrypted dumps + WAL archiving off-site (R2/B2), monthly restore test; `.wwebjs_auth` not backed up.
7. **Drop SQLite** incrementally (repositories per domain, then delete `db-adapter.js`).
8. **Same-domain hosting, HttpOnly cookies, CSRF header, authenticated `/uploads`.** *(Done in A-2/A-5.)*

**Approved business rules**
- Negative stock is allowed, with a clear UI/API warning.
- Fish stock: deduct estimated **gross** weight at order confirmation; record actual-weight differences at `/manifest` as ledger + stock adjustments.
- Operator discount cap: **min(৳50, 2% of items)**; above needs `order.discount` (manager/superadmin). *(Enforced since A-3.)*
- **Ledger (B-1 sign-off, 2026-12-01):** opening balance = `previous_due + Σ (total − paid) of open, non-transferred orders`; the leftover `previous_due` of `…766` (test fixture) and `…986` (= test order #13) is zeroed at cleanup; an order is charged to the ledger when staff create it (AI drafts only on confirmation), payments are credits, cancel/return/merge reverses, delivery moves no money; opening stock is per variant where variants carry stock (product stock = Σ variants).
- **Orders (B-2):** an item linked to a catalog product is priced from `unit_price` (or the variant's numeric price); only `order.discount` holders (manager/superadmin) may set a different price, and it is logged. Items already on an order keep the price they were sold at when edited. A second order for a customer's open (pending/processing) order to the same address joins that order (one shipment, one delivery charge, the newer one if given; discounts and packaging add up).
- **AI orders (B-3):** an AI order is a draft (`ai_draft`) that staff confirm; the AI reply lists items and quantities only and says the team will send the bill. Unmatched or ambiguous items are left for staff (`needs_review`), never guessed. Delivery charge is set by staff at confirmation.
- **Conversations vs customers (2026-12-01, default chosen while building; easy to change):** a WhatsApp thread is a conversation, not a customer. The thread index never creates customers; a real incoming message still creates a lead (customer row); orders and the contact sync create customers as before.
- **`ledger.adjust`** (lowering/correcting a recorded payment, reason required) is superadmin + manager only; accountants record payments but cannot lower them; a manager makes corrections. *(A-8; confirmed 2026-12-01.)*
- Stop creating new order-to-order debt-transfer chains once `customer_ledger_entries` exists; keep old chains for display only.
- Message text retention ≥ 2 years.
- Catalog `price` columns stay text (scraper display strings); Phase B adds a numeric `unit_price` for server-side pricing.

## 3b. Local `wa_auto_prod` state (Windows, 2026-12-01, authorized by the team)

The local production DB was prepared for manual testing (backup first:
`backend/backups/wa_auto_prod_before_local_reset_20261201_213520.dump`, git-ignored):
- all migrations applied (baseline faked, then 8 migrations up);
- test clutter removed: all 41 orders (#4–#44, with payments/logs), 21 messages, 86 campaigns,
  52 user sessions; `previous_due` set to 0 for the 2 customers; fixture customer `8801799887766` deleted.
  Kept: 115 customers, 3 groups (17 memberships), 8 catalog products + 1 category, 48 templates,
  tenant, users, plugins, WhatsApp account. `.wwebjs_auth` untouched;
- ledger cutover applied: ledger live with a ৳0 start, 16 opening stock rows, 2 products aligned to
  their variant stock (#16840 4 → 3.4, #16842 7 → 7.5), stock history = catalog;
- `ai_stage3_template` / `ai_funnel_rules` aligned with B-3 (no totals);
- new random `JWT_SECRET` / `JWT_REFRESH_SECRET` in `backend/.env`; `VITE_AI_API_KEY` removed from `frontend/.env`.
- `1765324800000_message_id_cleanup` and `1765411200000_message_deletions` applied by the user (2026-12-02).
- pending on this DB: `npm --prefix backend run db:migrate -- up` for `1765497600000_chat_workspace` (assignment, notes, reminders, AI summary; the inbox keeps working before it, those features answer 503).
On the VPS (Phase C) the same steps run again from a fresh dump of this DB; the superadmin password
must be changed from the public default before then.

## 4. Live rollout checklist (do together, after a backup)

1. **Backup** `wa_auto_prod` (+ `uploads/`).
2. `npm run db:migrate -- up 1 --fake` (marks the baseline as applied), then `npm run db:migrate -- up` (applies the 14 later migrations). Pre-check query for the NUMERIC migration is in its header.
3. **Ledger cutover** (hub + worker stopped, after the backup and migrations):
   a. `node scripts/reports/opening-balance-reconcile.js --exclude-orders 5,7-44` (read-only) and compare with the signed-off numbers (expected Σ opening ৳2,740 after zeroing).
   b. Dry run: `node scripts/ledger/cutover.js --db wa_auto_prod --delete-orders 5,7-44 --zero-due-for <…766 number>,<…986 number>` (full numbers are in the reconcile CSV in `backend/reports/`). Check the printed summary.
   c. Same command with `--apply`. It runs once (refuses if `ledger_state` exists) and verifies ledger/stock sums before committing.
   Starting the app on a migrated DB without the cutover is safe but shows the legacy dues and posts nothing.
4. **Rotate secrets in `backend/.env`:** `JWT_SECRET` and `JWT_REFRESH_SECRET` currently equal public defaults from the git history (production refuses to boot with them). Generate with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`. Change the live superadmin password (default `Admin@123456`); remove `SUPERADMIN_INITIAL_PASSWORD`. Optionally set `WA_SERVICE_TOKEN` (otherwise derived from `JWT_SECRET`).
5. **Check `app_settings`** after deploying: upserts were silently ignored before (C-10), so previously "saved" delays/windows may now take effect.
6. **Deploy hub + WhatsApp worker together** (service-token handshake; old/new cannot talk to each other). Restart both after rotating secrets.
7. nginx: `/uploads` must be proxied to the backend (not `alias`); SSL lines need certbot first. The new CSP header (A-9) is enforcing: after deploy, open the app once and check the browser console for CSP violations (expected sources: self, Google Fonts, `https:` images, mixkit sounds).
   PM2: reload `deploy/ecosystem.config.js` (`pm2 startOrReload`) so `exp_backoff_restart_delay` applies — the hub and worker now exit on uncaught exceptions.
   Remove `VITE_AI_API_KEY` from `frontend/.env` on every machine (no longer read; it used to ship the key inside the JS bundle) and rotate that key if a real one was ever set.
8. Behaviour changes users will notice (B-3): AI-taken orders appear under **AI Drafts** and must be confirmed (or rejected) by staff before stock and the customer's due change; the AI no longer tells customers a total or agrees to discounts.
   (B-2): operators can no longer type their own price for catalog products (they use the capped discount); a second order to the same open address joins the existing order number; memos are in Bangla and show today's total, previous due from the ledger, paid and total due; new orders no longer include old debt in their total.
   Earlier behaviour changes: lowering a recorded payment now needs a manager and a reason (A-8); everyone logs in once (old localStorage sessions dropped); campaigns pause when WhatsApp is disconnected (manual resume); fish memos/reminders now actually include their text; messages sent from the phone appear in the inbox immediately.

## 5. Remaining backlog

**Phase A (finish)**
- Phase A is complete (A-1 … A-9). Next: Phase B.

**Phase B (domain + structure)**
- B-1 **done** (signed off 2026-12-01; B-1a tables + reconcile, B-1b posting + cutover).

  **Reconcile on live (2026-12-01, read-only, 116 customers / 41 orders / 8 products):**
  as-is Σ opening ৳87,580 (UI shows ৳15,720: 36 duplicate pending test orders); excluding test orders #5, #7–#44 → 2 orders left, Σ opening ৳10,600, but ৳7,860 of it is `previous_due` with no backing order:
  `…766` ৳1,920 is the `enterprise_api` test fixture (হাসান মাহমুদ) written by tests run against prod before Phase 0; `…986` ৳5,940 equals test order #13's total (the fish route writes `previous_due = net balance`).
  Real remaining debt looks like order #6 only (৳2,740 incl. ৳1,880 carried from merged #4). Orders #4/#6 show `amount_paid` 100 with no `order_payments` row. 2 products: variant stock ≠ product stock (#16840 4 vs Σ3.4, #16842 7 vs Σ7.5).

  **Questions for sign-off:** (1) opening rule = `previous_due + Σ balance of open, non-transferred orders`; (2) zero `previous_due` of `…766` and `…986` at cleanup (or confirm a real due); (3) go-forward rule: an order is charged to the ledger when staff create it (AI drafts only on confirmation), payments are credits, cancel/return reverses, delivery moves no money; (4) stock opening per variant when variants carry stock (product stock = Σ variants).

  Code findings from the reconcile: fish `/orders/create` takes `previousDue` from the client and overwrites `customers.previous_due` with the net balance (double count with the open order) and records `amountPaid` without a payment row; the UI due shows only the newest active order. All fixed by B-1b/B-2.
- B-2 **done** (see section 2). Still on the legacy path: `POST /api/ai-brain/orders` (`db.addOrder`), handled in B-3.
- B-3 **done** (see section 2). Check-in point before B-4/B-5/B-6 (Phase C may come first).
- B-4 Repositories per domain with `ctx`/`tenant_id`, then delete `db-adapter.js` + `sqlite3`.
- B-5 Split `server.js` into route modules + `socket/hub.js` (no behaviour change).
- B-6 Real coverage gate (services/repositories/scheduler); strengthen `oms_production_integrity` (logs instead of asserting); bundle code-splitting (2.1 MB).
- B-7 Cleanup: 39 one-off scripts in `backend/`, `tmp/`, committed `coverage/`, dead `QRCodeView.jsx`; `crawler_frontier` unique `(process_id, url_hash)`.

**Phase C (VPS go-live)** — **approved, PAUSED until the VPS is provisioned** (2026-12-01). Plan, findings and the chosen D1–D7 (4 vCPU/8 GB Singapore VPS, `app`/`staging` subdomains, Cloudflare R2, Telegram alerts, separate staging SIM, low-traffic night cutover, sandboxed Chrome under a non-root `wa` user first) are in `docs/PHASE_C_PLAN.md`. Meanwhile: manual testing on Windows localhost and product features. B-4/B-5/B-6 deferred until after go-live.
- C-1 Linux Chromium lifecycle (orphan cleanup is Windows-only today), non-root `wa` user, Chromium sandbox, `pm2-logrotate`.
- C-2 nginx headers at server level, CSP, certbot order.
- C-3 Backups: `wal-g` to R2/B2 + nightly `pg_dump -Fc | age`, `pipefail`, uploads sync, monthly restore test.
- C-4 Retention worker (summary watermark, batches, dry-run first, kill switch).
- C-5 Observability: pino logs, `/healthz`, alerts; investigate PG connection timeouts seen at boot.
- C-6 Staging rehearsal with a test WhatsApp number + cutover runbook.

**Phase D (SaaS later)**: composite `(tenant_id, …)` uniqueness, per-tenant WhatsApp workers, tenant onboarding/quotas, per-tenant AI keys, Postgres RLS, per-permission/per-tenant socket rooms, cookieless media subdomain.

**Small follow-ups noted along the way**
- whatsapp-web.js: v1.34.7+ removes `window.Store`, which the worker's own page code (inbox, history, sources, phone history) uses. Upgrade plan: add a small `window.Store` compatibility shim (or port those calls to `window.require(...)` modules), then move to the current release and drop the patch. The lock resolves the library from `git+ssh://github.com/...`: on the VPS use an https git URL or the npm release so `npm ci` works without SSH keys (C-1).
- WhatsApp sources: status updates are kept text-only in one "Status updates" chat; channel/status media is never downloaded. Group chats still show the customer side panel (order creation from a group chat is not blocked yet). Old WhatsApp-Web automation limits remain (Cloud API evaluation is P3).
- Rollout: check `app_settings` keys `ai_funnel_rules` / `ai_stage3_template` / `ai_custom_instructions` on live (read-only). A saved custom text that tells the AI to state totals conflicts with B-3; the fixed ORDER MONEY RULE overrides it, but clean the text so the prompt is not contradictory.
- AI draft matching uses product names only; add synonyms/aliases per product if staff see many `needs_review` drafts for common local names.
- `db.addOrder` is unused since B-3 (delete in B-4).
- Unused since B-2 (delete in B-4): `db.createOrder`, `db.updateOrderStatus`, `db.updateOrderManifest`, `db.consolidatePendingOrders`, debt-chain processing, `db.updateCustomerDue` / `incrementCustomerDue` / `adjustOrderBalance`, `fishService.formatFishMemo`.
- Legacy fish orders (pre-B-2) have the ice-box fee inside `total_amount` but `packaging_charge` 0: editing one at `/manifest` drops that fee (the ledger shows the difference). Re-enter it as packaging when editing such an order.
- `/api/v1/fish/calculate*` previews still add the client's `previousDue` (display only; the fish UI fills it from the ledger via customer search).
- The old fish memo used `{a|b}` spintax and a `{CompanyName}` placeholder that were sent raw; the new memo is plain Bangla with the business name from the profile.
- 500 responses now say "Internal server error … request id"; staff who report errors should quote the id (grep `[HTTP 500] <id>` in the API log).
- `db.processSmartOrderPayment` / `db.updateOrderPayment` / `db.addOrderPayment` are no longer used by routes (A-8); delete with the repositories work (B-4).
- SSRF: Playwright resolves DNS itself, so a rebinding window between our check and Chromium's lookup remains for the dynamic driver (axios paths are checked at connect time). Acceptable while scraping is `ai.brain` (superadmin/manager) only.
- nginx: locations with their own `add_header` (static assets) drop the server-level security headers (C-2).
- `tenant_plugins.tenant_id` is `VARCHAR` while `tenants.id` is `UUID` (tenants inherit `'default'` plugin config for now).
- Lower the frontend type-error baseline as errors are fixed (several are missing type definitions, e.g. `OrderStatus` lacks `'merged'`).
- `real_data_campaign.test.js` stays quarantined until a `*_test` clone-of-prod script exists.
