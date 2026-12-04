# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅; campaigns add-ons ✅; Connect redesign ✅; **smart scheduling ✅** (branch `feat/smart-scheduling`, worktree `G:/Antigravity/WA-Auto-sched`; merge into this checkout once the theme-token sweep is committed). **Next:** analytics (read `docs/plan/B4.md`).
- **Last code commit:** `a382031`+`d91c565`+`ea2f717` smart scheduling (send gate, queue, retries, adaptive speed, live rules, plan/ETA, best hours, recurring, calendar). Before: `441b4b5` Connect; `bf40c75`/`23fc74d` campaign add-ons.
- **Waiting on the user:** free AI keys in AI Failover → AI Key Pool. **Apply `backend/migrations/1766188800000_campaign_ab.sql` to wa_auto_prod** (adds `campaigns.ab_group_id` + `variant_label`) **and `1766275200000_campaign_recurrence.sql`** (recurring campaigns; until then repeats save as one-off with a warning). Before: campaign_recipients + 1766102400000 rules applied 2026-12-03.
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
