# Scheduled campaign + countdown — human-in-the-loop test (2026-12-06)

Goal: prove the scheduler and the countdown work end to end. Claude prepares and checks; the user clicks.

## What the countdown can do today (`ScheduledCountdownManager.tsx`)
| Action | In the countdown? | How / API |
|---|---|---|
| Pause | Yes | `PATCH /api/processes/:id/pause` → status `paused` |
| Resume | Yes, asks "add minutes?" first | `PATCH /api/campaigns/scheduled/:id/resume` `{additional_minutes}` |
| Edit | Message only | `PATCH /api/campaigns/scheduled/:id` `{message}` (only pending / paused) |
| Change time | Only "+5 min", and only when another campaign starts within 5 min | API accepts `scheduled_at`, UI has no time editor |
| Cancel | Yes, with "cannot be undone" confirm | `PATCH /api/processes/:id/cancel` |
| Delete | No — only from Scheduled queue → history row | `DELETE /api/campaigns/scheduled/:id` |

Opens by itself in the last 30 min or when paused (otherwise a small pill); "urgent" in the last 2 min;
pre-flight WhatsApp check 10 s before launch. The scheduler (`scheduler.js`) ticks once a minute.

## Setup (safe: nothing is really sent)
- Browser preview on the isolated pair from `.claude/launch.json`: `backend-testdb-3101` (hub on
  `wa_auto_test`, no WhatsApp worker) + `frontend-3100`. Never 3000/3001 or `wa_auto_prod`.
- Log in with the test fixture user; a test contact group with 1–2 dummy numbers.
- Claude creates dummy campaign A for now + 25 min (countdown opens at once) and B for now + 40 min.

## Steps (Claude asks → the user does it in the preview → Claude checks UI, DB row, API, socket events)
1. Look: countdown open, time left and ring correct, A shown before B.
2. Pause A → status `paused`, timer frozen, card stays open.
3. Resume A with 0 min, then pause + resume with 5 min → `scheduled_at` moved by 5 min.
4. Edit A's message → new text saved; empty / > 4096 chars refused.
5. Move B to 3 min after A (Claude, via API) → overlap warning, user clicks "+5 min" → B moved.
6. Cancel B → confirm modal, status `cancelled`, B leaves the countdown.
7. Delete B from Scheduled queue history → row gone.
8. Let A reach zero: pre-flight shows "WhatsApp not ready" (no worker), then record what the scheduler does
   at the minute tick (expected: starts, then holds or fails with a clear message — no crash, no silent loss).
9. Optional, only with the user's explicit OK: one real send to the user's own number on the live app.

## Output
Pass / fail per step in this file; each bug found → its own fix PR (tests first).
