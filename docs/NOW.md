# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers, outbox + AI queue ✅; next **messages read/write** (addMessage, chat history, context) → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `3a98c60` (B-4.3 outbox + AI queue; 585 tests + coverage green, live read OK).
- **Waiting on the user:** nothing. B-5 live smoke ✅ (2026-12-02: 3 AI replies queued, sent by the outbox, queue empty).
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
