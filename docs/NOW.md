# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅; campaigns add-ons ✅; Connect redesign ✅; smart scheduling ✅; progress dialog + countdown ✅ (PR #1 merged, `a55668d`); **Contacts layout ✅** (branch `feat/contacts-layout`, PR to main: full-height list, compact header + Insights toggle, density, 25/50/100 rows, selection in toolbar; later: virtual list, mobile cards, reusable list-page layout). **Next:** analytics (read `docs/plan/B4.md`).
- **Last code commit:** `feat/contacts-layout` (Contacts page layout + stats/sort fixes). Before: `fb79389` progress dialog. Before: `a382031`+`d91c565`+`ea2f717` smart scheduling (send gate, queue, retries, adaptive speed, live rules, plan/ETA, best hours, recurring, calendar). Before: `441b4b5` Connect; `bf40c75`/`23fc74d` campaign add-ons.
- **Waiting on the user:** free AI keys in AI Failover → AI Key Pool. Migrations: all 24 applied to wa_auto_prod (`1766188800000_campaign_ab` + `1766275200000_campaign_recurrence` confirmed 2026-12-04).
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
