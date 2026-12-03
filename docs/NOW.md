# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅ — **B-4.3** in progress: settings, media assets, WA account, templates, groups, customers, outbox + AI queue, messages ✅; next **analytics**, then campaigns/executions → read `docs/plan/B4.md` (only that file).
- **Last code commit:** `b824c9d` AI campaign form redesign (Send now via campaign engine); `8442c50` template form redesign; `92b715f` Campaign page redesign (header stats, tabs, cards); `3298b50` campaign rules screens + `fc823b4` rules engine: Settings › Campaign Rules (frequency cap, warm-up, safety pause, tracking, AI tag words; audit-logged), per-campaign override + pre-launch audience check, follow-up sequences + runner, report → group, rule-based groups. Before: `f0e1f60` socket reconnect, `fc8cb6d` offline reports, `f7b7a0f` campaign Phase 1+2.
- **Waiting on the user:** free AI keys in AI Failover → AI Key Pool. (Migrations campaign_recipients and 1766102400000 campaign rules applied to wa_auto_prod 2026-12-03.) Not built yet: test send, AI offer brief, revenue attribution, hot leads, A/B, send-time, CSV export.
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
