# Phase C — VPS go-live plan

Status: **approved, PAUSED until the VPS is provisioned** (approved 2026-12-01). Until then the team tests
manually on the Windows localhost setup and works on product features; nothing in this plan is implemented yet. Branch baseline: Phase A + B-1/B-2/B-3 done, backend 364/364,
frontend type-check 54. B-4/B-5/B-6 (repositories, `server.js` split, coverage gate) are **not** go-live
blockers and are deferred; B-7 cleanup items that touch deployment are folded in below.

Goal: move Fresh Flow BD from the Windows PC (`wa_auto_prod` on localhost) to an Ubuntu 24.04 VPS, with
backups we have actually restored, alerts that reach a person, and a rehearsed cutover — without losing
an order, a payment or the WhatsApp session for longer than the planned window.

---

## 1. What the code and scripts do today (findings)

| Area | Finding | Risk on a VPS |
|---|---|---|
| Chromium | `setup-ubuntu-vps.sh` installs `chromium-browser`, which on 24.04 is a **snap** shim. Puppeteer + snap Chromium has known confinement problems (profile/`/tmp` access). `getChromePath()` prefers `/usr/bin/google-chrome-stable` if present. | WhatsApp worker fails to start or crashes randomly |
| Orphan browsers | Orphan cleanup in `server.js` and `resource-watchdog.js` is **Windows-only** (`taskkill`, PowerShell). | Leaked Chromium processes eat RAM until OOM |
| Sandbox / user | PM2 runs as **root** (`pm2 startup -u root`); Chromium runs with `--no-sandbox`. | A browser exploit = root on the server |
| Runtime patching | The worker rewrites `node_modules/whatsapp-web.js/.../Store.js` at boot; WA Web version HTML is fetched from a GitHub raw URL at start. | Fails on a read-only/non-root install; GitHub outage = worker can't start |
| Backups | `backup-cron.sh`: local `pg_dump \| gzip` without `pipefail` (a failed dump still "succeeds"), password falls back to `wa_admin`, no uploads, no encryption, no off-site, never restored. | Silent data loss |
| Health | No unauthenticated `/healthz`; `/api/system/status` needs a login. Logs are `console.*` into PM2 files with no rotation. | Nobody knows it is down; disk fills with logs |
| Setup script | Tells the operator to run `migrate-sqlite-to-pg.js` (obsolete — migrations are `node-pg-migrate` now); prints the DB password to the terminal. | Wrong schema / leaked secret |
| nginx | Static-asset `location` drops server-level security headers; SSL lines need certbot first (A-9 note). | Weaker headers; first boot fails |
| Boot | PostgreSQL connection timeouts seen at boot (C-5 backlog). | Flaky restarts |

## 2. Workstreams

Each item ends in something testable on **staging** first. Estimates are focused working days.

### C-1 Server baseline & WhatsApp worker on Linux (≈2 d) — go-live blocker
- Non-root `wa` user owns `/srv/wa-auto` (releases, `uploads/`, `.wwebjs_auth/`, `.env` 0600). PM2 under `wa` (`pm2 startup systemd -u wa`).
- SSH key-only, root login off, `fail2ban`, `unattended-upgrades`, UFW 22/80/443 only, PostgreSQL listening on localhost only.
- Chrome: install **Google Chrome stable (.deb)** (or Puppeteer's pinned Chrome for Testing), not the snap. Try the Chromium sandbox under `wa`; Ubuntu 24.04 restricts unprivileged user namespaces via AppArmor, so verify on staging and keep `--no-sandbox` only as a documented fallback (non-root user still contains it).
- Linux orphan cleanup: on worker start/exit, kill only Chrome processes whose command line contains our profile dir (`session-wa-auto-client`), remove stale `SingletonLock`; port the watchdog the same way. PM2 `kill_timeout` so the worker can close Chrome.
- Replace the runtime `Store.js` rewrite with `patch-package` at install time; pin the WA Web version (local cache with remote fallback) so start-up does not depend on GitHub.
- `pm2-logrotate` (size + days), memory limits already in `ecosystem.config.js`.
- **Done when:** staging worker links by QR, survives `pm2 restart`, a forced crash, and a reboot without orphan Chrome or a lost session.

### C-2 nginx & TLS (≈0.5 d) — blocker
- Security headers + CSP in an `include` snippet used by every `location` (fixes the dropped-headers issue); HSTS after TLS works.
- Order: HTTP-only config → `certbot --nginx` → enable the 443 block; auto-renew timer check.
- `/uploads` stays proxied (A-5), WebSocket timeouts as today, `client_max_body_size` aligned with the upload limit.
- **Done when:** SSL Labs A, CSP shows no violations in the browser console on staging, sockets connect over `wss`.

### C-3 Backups & restore (≈2 d) — blocker (decision Q6)
- Nightly `pg_dump -Fc` → encrypted with `age` → uploaded to off-site object storage (R2 or B2), `set -euo pipefail`, credentials from a root-only env file, success heartbeat to the alerting service.
- WAL archiving with `wal-g` to the same bucket (point-in-time recovery between dumps).
- `uploads/` synced nightly (`rclone`, encrypted remote). `.wwebjs_auth` is **not** backed up (re-link by QR).
- Retention: dumps 30 daily + 12 monthly; WAL 14 days. Bucket with object lock / versioning so a compromised server cannot delete history.
- **Monthly restore test** script: restore latest dump into `wa_auto_restore_test`, run the read-only reconcile report against it, compare totals, alert on failure.
- **Done when:** a restore from the bucket onto a blank staging DB reproduces the ledger balances (reconcile totals match).

### C-5 Observability (≈1.5 d) — blocker for the parts marked *
- * `GET /healthz` (public, no details: process up) and `GET /readyz` (DB reachable, ledger live, worker socket connected, WhatsApp state) — `readyz` behind the service token or localhost only.
- * External uptime monitor on `/healthz` + backup heartbeat + "WhatsApp disconnected > 5 min" alert, delivered to the owner's phone (channel: decision below).
- pino JSON logs with request id (A-9 already adds `X-Request-Id`), redacting tokens/cookies/phone numbers in debug lines.
- Investigate the boot-time PG connection timeouts (pool warm-up / retry with backoff, `connectionTimeoutMillis`).
- Disk / memory alerts (node exporter or the provider's monitoring).

### C-6 Staging rehearsal & cutover runbook (≈2 d incl. rehearsal) — blocker
- Staging = same VPS image (or a second small VPS), its own DB `wa_auto_staging`, its own subdomain, a **separate test WhatsApp number**. Never the real number.
- `deploy/release.sh`: build frontend, `npm ci --omit=dev`, backup → `db:migrate` with explicit `PG_DATABASE` → switch `current` symlink → `pm2 reload` hub **and** worker together (service-token handshake) → smoke test `/readyz`. Rollback = previous release symlink (+ restore if a migration ran; `down` stays blocked).
- **Rehearsal on staging with a copy of production data** (restored from a fresh dump of the Windows DB): migrations, test-order cleanup, ledger cutover dry run → apply, reconcile totals vs. the signed-off ৳2,740, smoke test (order → payment → memo, AI draft → confirm), restore test.
- Cutover runbook (Windows PC → VPS), target window ≤ 60 min, announced to staff:
  1. Freeze: stop campaigns, stop the Windows hub + worker.
  2. `pg_dump -Fc` on Windows + copy `uploads/`; checksum both.
  3. Restore on the VPS, run migrations, B-1 rollout steps (cleanup, cutover `--apply`), rotate secrets (rollout checklist §4).
  4. Start the hub, link WhatsApp by QR on the VPS (the Windows session is logged out first).
  5. Smoke test, check `app_settings` (delays/windows, AI prompt texts), unfreeze.
  6. Keep the Windows DB read-only and untouched for 30 days as a fallback.
- Fallback: if the VPS is not healthy by the end of the window, restart the Windows setup (its DB was not modified) and reschedule.

### C-4 Retention worker (≈1.5 d) — **after** go-live, before day 60
- Per Q6: orders/payments/ledger forever; message text ≥ 2 years; order/payment media forever; other media purged after 60–90 days.
- Summary watermark per contact before any purge, batched deletes, dry-run report first, kill switch setting, runs off-peak. Not needed on day 1 (data volume is small).

### Small items folded in (from B-7 / follow-ups)
- Fix `setup-ubuntu-vps.sh` next steps (node-pg-migrate, no `migrate-sqlite-to-pg`), stop printing the DB password, create the `wa` user.
- Remove committed `coverage/`, `tmp/`; keep the 39 one-off scripts out of the deployed release (`.deployignore` / release build step).
- ~~Hide sidebar items by permission~~ — done before Phase C (sidebar follows `useAuth().can()`).

## 3. Order and timeline

1. **Week 1:** C-1 + C-2 on staging (needs the VPS + domain + test number).
2. **Week 1–2:** C-3 backups + restore test, C-5 health/alerts, `release.sh`.
3. **Week 2:** C-6 full rehearsal with production data → fix findings → **go-live window**.
4. **Within 60 days after go-live:** C-4 retention worker; then decide on B-4/B-5/B-6 vs product features.

Total ≈ 9–10 focused days before go-live, plus the decisions below.

## 4. Decisions (chosen 2026-12-01)

| # | Decision | Chosen |
|---|---|---|
| D1 | VPS provider & size | 4 vCPU / 8 GB RAM VPS in **Singapore** (provider picked at purchase) |
| D2 | Domain / subdomains | `app.<domain>` (production), `staging.<domain>` (staging) |
| D3 | Off-site backup storage | **Cloudflare R2**, with object lock / versioning |
| D4 | Where alerts go | **Telegram** (works when WhatsApp is down) |
| D5 | Test WhatsApp number for staging | A **separate staging SIM**; staging never uses the business number |
| D6 | Go-live window | **Low-traffic night** cutover, staff informed; Windows PC kept read-only as 30-day fallback |
| D7 | Chromium sandbox | **Sandboxed Chrome under the non-root `wa` user first**; `--no-sandbox` (still non-root) only if 24.04 blocks it, documented |

## 5. Out of scope for go-live

B-4 repositories / delete `db-adapter.js`, B-5 `server.js` split, B-6 coverage gate and bundle splitting,
Phase D (multi-tenant). Revisit after go-live together with product features.
