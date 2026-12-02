# Rollout checklist (live / VPS, together with Phase C, after a backup)

1. **Backup** the DB (+ `uploads/`).
2. `npm run db:migrate -- up 1 --fake` (baseline), then `npm run db:migrate -- up` (16 later migrations;
   pre-check query for the NUMERIC migration is in its header).
3. **Ledger cutover** (hub + worker stopped):
   a. `node scripts/reports/opening-balance-reconcile.js --exclude-orders 5,7-44` (read-only), compare
      with the signed-off numbers (Σ opening ৳2,740 after zeroing).
   b. Dry run `node scripts/ledger/cutover.js --db <db> --delete-orders 5,7-44 --zero-due-for <…766>,<…986>`
      (full numbers: reconcile CSV in `backend/reports/`); then the same with `--apply` (runs once,
      verifies sums). Without the cutover the app is safe but shows legacy dues and posts nothing.
4. **Secrets**: new `JWT_SECRET` / `JWT_REFRESH_SECRET`
   (`node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`); change the superadmin
   password (default `Admin@123456`), remove `SUPERADMIN_INITIAL_PASSWORD`; optional `WA_SERVICE_TOKEN`;
   optional `WEB_PUSH_PUBLIC_KEY/PRIVATE_KEY/SUBJECT` (else generated into `app_settings`).
5. Check `app_settings` (delays / windows saved before C-10 may now take effect).
6. Deploy hub + worker together (service-token handshake). PM2: `pm2 startOrReload deploy/ecosystem.config.js`.
7. nginx: `/uploads` proxied (not `alias`), certbot before the SSL lines, CSP: open the app and watch the
   console. Remove `VITE_AI_API_KEY` from `frontend/.env` everywhere; rotate it if a real key was set.
8. `npm install` uses the npm registry only (no git+ssh); `PUPPETEER_SKIP_DOWNLOAD=true` when the system
   Chrome is used; `postinstall` applies `patches/`.

**Users will notice:** AI orders appear as **AI Drafts** to confirm; the AI never states totals; operators
use the capped discount instead of their own price; a second order to the same open address joins it; Bangla
memos from the ledger; lowering a payment needs a manager + reason; everyone logs in once; campaigns pause
when WhatsApp disconnects; failed sends show ❌ with retry; delete-for-everyone is real.
