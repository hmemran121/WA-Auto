# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers, outbox + AI queue, messages ✅; next **analytics**, then campaigns/executions → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `fa938cc` (AI key pool: multi-provider keys, quota rotation; 635 tests green).
- **Waiting on the user:** ⚠️ WhatsApp LOGOUT on 2026-12-03 ~08:05 (rapid backend saves restarted the worker mid-start): re-scan the QR. Then add free AI keys in AI Failover → AI Key Pool. Decide on a narrower nodemon watch for the worker.
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
