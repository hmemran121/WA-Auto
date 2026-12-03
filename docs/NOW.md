# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers, outbox + AI queue, messages ✅; next **analytics**, then campaigns/executions → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `c08916f` (B-4.3 messages; 596 tests + coverage green, live read OK).
- **Waiting on the user:** Gemini key is on the FREE tier (20 requests/day for gemini-2.5-flash-lite; hit on 2026-12-03, resets ~14:00 BD time): enable billing in Google AI Studio before relying on AI replies. Photo prompt fixed (`f83d517`).
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
