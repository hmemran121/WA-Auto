# NOW (read this first; ≤ 15 lines)

- **Active step:** B-5 ✅; B-4.1–4.2 ✅; campaigns add-ons ✅; Connect redesign ✅; smart scheduling ✅; progress dialog + countdown ✅ (PR #1 merged, `a55668d`); Contacts layout ✅ (PR #2, `01a4eb9`); list pages ✅ (PR #3, `cb62712`); header phase 1 ✅ (PR #4, `ee98e1d`); header phase 2 ✅ (PR #5, `109d2a8`); header phase 3 ✅ (PR #6, `abdf980`); B-4.3 analytics ✅ (PR #7); campaigns + executions ✅ (PR #8, `65b20b1`); **B-4.3 AI brain knowledge base ✅** (branch `refactor/ai-brain-repo`: 28 functions → `core/repositories/ai-brain.js`). **Next:** B-4.3 semantic cache, then orders/finance (`docs/plan/B4.md`). Known bug kept 1:1: `addAIProduct` without technical attributes fails (jsonb ← '').
- **Last code commit:** `refactor/ai-brain-repo` (AI brain repo). Before: `0a2e818` campaigns repo; `95495b1` analytics repo; `ed95379` ring, bell; `93be58d` Ctrl K; `fa2d905` header; `1e95672` list pages; `ea9cbb0` Contacts layout; `fb79389` progress dialog. Before: `a382031`+`d91c565`+`ea2f717` smart scheduling (send gate, queue, retries, adaptive speed, live rules, plan/ETA, best hours, recurring, calendar). Before: `441b4b5` Connect; `bf40c75`/`23fc74d` campaign add-ons.
- **Waiting on the user:** free AI keys in AI Failover → AI Key Pool. Migrations: all 24 applied to wa_auto_prod (`1766188800000_campaign_ab` + `1766275200000_campaign_recurrence` confirmed 2026-12-04).
- **Blockers:** none. Phase C paused until the VPS exists.
- **Rules / status / decisions:** `docs/REMEDIATION_HANDOFF.md` — read only when unsure of a rule.
- **Live numbers:** `npm --prefix backend run status` (git, migrations, type-check baseline, doc budgets).
- **History:** `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

Update this file at every checkpoint (active step, last commit, waiting/blockers). Keep ≤ 15 lines.
