# Plan — open work (excluding Phase C)

Read only the file of the step that is active (`docs/NOW.md` says which).

| File | Scope | Size budget |
|---|---|---|
| `B5.md` | Socket hub + workers out of server.js (next) | ≤ 40 lines |
| `B4.md` | Repositories, remove `db-adapter.js` | ≤ 40 lines |
| `followups.md` | Small items S1–S8 | ≤ 30 lines |
| `SCHEDULE_TEST.md` | Scheduled campaign + countdown test with the user (active) | ≤ 45 lines |
| `BACKLOG.md` | Later, not now (dark mode, page translation) | ≤ 20 lines |
| `rollout.md` | Live / VPS rollout checklist (use with Phase C) | ≤ 40 lines |

Order: B-5 → B-4 (4.1–4.2, then domains, then 4.4); follow-ups in between; Phase C when the VPS exists
(`docs/PHASE_C_PLAN.md`).

Rules for every step: no behaviour change unless stated · tests first for code that moves · one commit per
step, green `npm test` + type-check ratchet + `vite build` (+ `npm run test:coverage`) · nodemon-safe atomic
saves · live smoke test with the user's app after each phase · finished steps shrink to one `✅` line ·
`npm run status` (backend) checks the doc size budgets.
