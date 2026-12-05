# PD: progress dialog (ProcessModal) + countdown popup — ✅ done 2026-12-05 (branch `fix/progress-dialog`)

Rules: `docs/plan/README.md`. Review + fix 2026-12-05. Tests: `backend/tests/integration/progress_dialog.test.js`,
`hub_relays.test.js` (delays/speed/live edit). Browser-checked on wa_auto_test (desktop + 375 px).

| Step | Result |
|---|---|
| ✅ PD-1 Safety | `scheduler.updateCampaignDelay` clamps to 5 s floor, refuses unknown runs/NaN; new `setCampaignSpeed` (0.5–2× of the campaign's own delays). Dialog sends `{ speed }` with ack (was hard-coded 8–15 s, 5× = 1.6 s). Live edit routed by `source` (scheduled edits used to go to the instant engine), empty text refused, saved to `campaigns.message` + `active_executions.payload`. Jitter waits exactly the time shown. |
| ✅ PD-2 Numbers | Server `etaAt` from `campaign-planner.simulate` on every progress event; resume keeps `current`; events of another run ignored; sent/failed count recipients only; Failed shown. |
| ✅ PD-3 Recovery | Reload re-opens running/paused campaigns (sync sends a summary, no recipient lists); `PATCH /api/campaigns/scheduled/:id` used a missing `db.updateScheduledCampaign` (always 500) → `schedule.updatePending`; resume checks `scheduled_campaign`; dead code removed. |
| ✅ PD-4 Speed | Logs/recipients capped at 300; one 1 s clock; plain log rows; no render-time `console.log`. |
| ✅ PD-5 Countdown | Days shown; soonest campaign; opens itself only ≤ 30 min before / when paused, else a pill; minimise remembered per campaign; Save/+5 min errors shown. |
| ✅ PD-6 UI | `role=dialog`, Esc, focus trap, theme tokens, phone layout, ConfirmationModal for Stop, inline errors; Discard really discards (no autosave). |

Follow-ups: AI brain view opens its own ProcessModal as well as the global one (check for a double dialog);
`ContactsView` chunk 516 kB.
