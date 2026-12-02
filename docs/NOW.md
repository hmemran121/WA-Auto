# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers ✅; next domain **messages / outbox / AI queue** → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `ebe6ed0` (B-4.3 customers; 572 tests + coverage green, live read OK).
- **Waiting on the user:** nothing for B-4; live test of an AI auto-reply on a real chat (B-5 smoke).
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
