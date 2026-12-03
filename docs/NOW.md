# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅; campaigns add-ons ✅; Connect section redesign + real device logout ✅ (`441b4b5`). **Next:** analytics (read `docs/plan/B4.md`).
- **Last code commit:** `441b4b5` Connect: wa-logout chain, responsive redesign, live diagnostics; before it `bf40c75`/`23fc74d` the 7 campaign add-ons (their UI commit).
- **Waiting on the user:** free AI keys in AI Failover → AI Key Pool. **Apply `backend/migrations/1766188800000_campaign_ab.sql` to wa_auto_prod** (adds `campaigns.ab_group_id` + `variant_label`). Before: campaign_recipients + 1766102400000 rules applied 2026-12-03.
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
