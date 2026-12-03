# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers, outbox + AI queue, messages ✅; next **analytics**, then campaigns/executions → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `1e310d5` blocklist panel in Settings; `bd74236` send blocklist (STOP opt-out + skip numbers not on WhatsApp in both campaign engines; migration send_blocklist applied). Before that `7458ac3` (AI usage tracking).
- **Waiting on the user:** add free AI keys in AI Failover → AI Key Pool and test them. WhatsApp re-linked; worker now has its own nodemon watch (`7baedb4`), hub-only edits no longer restart it.
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
