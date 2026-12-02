# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers ✅; next domain **messages / outbox / AI queue** → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `e479d55` (fix: outbox JSON.parse on jsonb + AI queue LIKE on jsonb; 577 tests green). Messages port: outbox/AI queue next.
- **Waiting on the user:** restart `npm run dev` (hub was down at 2026-12-02 check); then live AI auto-reply test (B-5 smoke, now unblocked by the outbox fix).
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
