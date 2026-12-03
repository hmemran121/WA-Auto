# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers, outbox + AI queue, messages ✅; next **analytics**, then campaigns/executions → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `f7b7a0f` campaign Phase 1+2: per-recipient tracking (campaign_recipients + report screen), daily-limit wait, scheduled delay, Smart Resend, 10 MB body, 5,000-number tests. Before: `1e310d5` blocklist panel, `bd74236` send blocklist.
- **Waiting on the user:** OK to apply migration `1766016000000_campaign_recipients.sql` to wa_auto_prod (not applied; campaigns fail tracking until it is). Also: free AI keys in AI Failover → AI Key Pool.
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
