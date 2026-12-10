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

## Results (2026-12-09, run on 3100/3101 + `wa_auto_test`, nothing sent)
| Step | Result | Notes |
|---|---|---|
| 1 Look | ✅ | Opened by itself, 24m 54s, ring, A as "next campaign". |
| 2 Pause | ✅ | `paused`, `paused_at` set, card stays open (shows "Paused", not the time left). |
| 3 Resume | ✅ | 0 min: time unchanged. +5 min: new time = old + pause length + 5 min, `original_scheduled_at` kept. F1. |
| 4 Edit | ✅ | Saved. Empty: Save disabled. API refuses empty and > 4096 (as 409, should be 400; fixed in `fix/schedule-edit-400`: bad input 400, a campaign that is gone or already running 409). |
| 5 Overlap | ❌ | Warning shown, but "+5 min" never clears it: F3. |
| 6 Cancel | ✅ | Confirm modal, `cancelled`, B left the countdown, warning gone. |
| 7 Delete | ✅ | Row gone (DB and UI). F4, F5. |
| 8 Launch, no WhatsApp | ✅ | Pre-flight "WhatsApp is in state: DISCONNECTED", tick started it, gate auto-paused, 0 sent / 0 failed, no crash. F6, F7. |
| 9 Real send | ✅ | 2026-12-09, live app (3000/3001, `wa_auto_prod`), user's OK. One contact (the user's own phone), template text, scheduled a few minutes ahead: the tick started #87, 1 sent / 0 failed → `completed`, received on the phone. F8, F9 seen in the log. |

Findings (each → its own fix PR, tests first):
- **F3** ✅ fixed (`fix/countdown-overlap`): "+5 min" moved the shown campaign by 5 min, not past the other one. Gap 3 → 2 → 3…: the warning never cleared and both drifted later (A +15 min after 3 clicks). Now "Move after" calls `PATCH /api/campaigns/scheduled/:id/clear-overlap`, which moves it to the first time ≥ 5 min from every other pending campaign (`countdown_overlap.test.js`; checked in the preview: one click, warning gone).
- **F6** ✅ fixed (`fix/running-pause-status`): pausing a running campaign (auto or by the user) left the row `running` with `paused_at` NULL, so the queue said "Live". Now `setRunningCampaignPaused` stamps / clears `paused_at` and keeps `running` (never back to `pending`: that would start it twice); auto-pause also refreshes the queue, which shows "Exec Paused" from the row (`running_pause_status.test.js`; checked in the preview after a reload).
- **F7** ✅ fixed (`fix/pause-reason`): the pause reason was emitted but dropped; the dialog only said "Paused — nothing is sent until you resume". Now the reason is saved on the job (`active_executions.payload.pause_reason`, cleared on resume / manual pause), sent in the reload summary, shown as "Paused: <reason>" and logged (`pause_reason.test.js`; checked in the preview, also after a reload).
- **F2** ✅ fixed (`fix/past-start-time`): edit accepted a past `scheduled_at` (create refuses with 400) and the campaign fired at the next tick. `updatePending` now refuses a start that is not in the future ("Start time must be in the future"); a unit test that used a fixed date (it would have broken on 2026-12-10) now uses one relative to now (`past_start_time.test.js`; checked on the running hub: past and "now" refused, future saved).
- **F5** ✅ fixed (`fix/history-delete`): delete removed the row from the list even if the server failed (`apiFetch` does not throw on 4xx/5xx). The row now leaves only on success; otherwise the server's reason shows above the history and the list reloads. Also: the server deleted a campaign's messages before checking it may be deleted (a refused delete of a running campaign lost them); the check now comes first, and a campaign that is already gone answers 404 "not found (already deleted?)" (`history_delete.test.js`; checked in the preview: stale row → banner + list reloaded; normal delete unchanged).
- **F1** ✅ fixed (`fix/resume-shift`): resume with "None" did not add the paused time, +N did (pause length + N); the dialog promises the pause length always. "None" went to `/api/processes/:id/resume`, which only flipped the campaign back to pending. Now a paused waiting campaign always goes to the scheduled route, and the general route also moves the start for one (pause length + extra minutes). Also: `resumeScheduledCampaign` set 'pending' whatever the status; it now only changes a paused or pending campaign (a running one would have been started twice) (`resume_shift.test.js`; checked in the preview: paused 10 min, "None" → start +10.3 min, original start kept).
- **F4** ✅ fixed (`fix/history-delete-confirm`): history delete was permanent with no confirm, and the trash icon only showed on hover (invisible on touch screens). The icon is now always shown (with a label for screen readers) and a delete asks first: "Delete from history? … deleted for good. This cannot be undone." (frontend only, no unit-test runner there; checked in the preview: icon visible without hover, Cancel → no request and the row stays, Delete → 200 and the row is gone).
- **F8** ✅ fixed (`fix/system-sender-reply`, seen in step 9's log): `incoming.js` skipped only `status@broadcast`, so a message from WhatsApp's system account `0@c.us` (formatted to "0", not empty) was shown as a chat "0", the AI auto-reply answered it and the outbox sent the reply to `0@c.us`. New `core/messaging/system-senders.js` (`isWhatsAppSystemId`: status@broadcast, or a phone-style id with < 7 digits); the hub ignores such senders before anything is shown or answered (one log line), and the outbox fails any entry for one as "WhatsApp system account: never sent" (`system_senders.test.js`, `system_sender.test.js`, `outbox_dispatcher.test.js`).
- **F9** ✅ fixed (`fix/large-media-socket`, seen in step 9's log): each `Media re-downloaded … (video/mp4)` closed the worker's socket, then a reconnect and a full inbox resync. Cause (proven by a test): the worker sends media as base64 inside socket messages and allows files up to 25 MB, but the hub's socket.io server kept the **1 MB** default `maxHttpBufferSize`. Worse than seen: any **incoming** photo / video over ~750 KB in a direct chat closed the connection too, and that message was lost. New `core/messaging/media-limits.js`; the hub accepts the largest file as base64 + 2 MB (`large_media_socket.test.js`: 2 MB photo stored, 3 MB video re-downloaded, worker stays connected; `media_limits.test.js` keeps the worker's and the hub's 25 MB equal). Live check: the same 14.6 MB video re-downloaded and saved, no disconnect.
- **F10** ✅ fixed (`fix/history-chat-match`, seen while checking F9): the worker's history page code matched chats and cached messages by **substring** (`targetJid.includes(user)`), so WhatsApp's own chat `0@c.us` (user "0") matched almost every number, group and LID. Proven by a test and by the live DB: its notices sat in chat `3762408186068` (a LID kept as a number; the real chat is 8801724701657) and in group `120363426868963398` (rows 275, 148, 151; 151 is the F9 video). Page code moved to `core/whatsapp/history-page.js` with exact matching (`history_page.test.js`, fake Store); the hub also drops history messages from a WhatsApp system account (`hub_relays.test.js`). Live check (2026-12-10): Rifat's chat now opens `3762408186068@lid` and returns 0 messages (before: 3, all from 0@c.us); the stray chat `3762408186068` no longer opens 0@c.us; no new 0@c.us rows. Old rows cleaned on the live DB 2026-12-10 with the user's OK: messages 148, 151, 275, 276, conversation `3762408186068`, the F9 mp4 (backup `backend/backups/wa_auto_prod_2026-12-10_before_f10_cleanup.dump`). Left: a `customers` row `3762408186068` "Rifat Vai" (his LID kept as a number).
- **F11** ✅ fixed (`fix/history-media-text`, seen in the live DB while fixing F10): history stored a photo / video's **JPEG thumbnail (base64) as its text** (`text = m.body || …`; for media WhatsApp Web keeps the thumbnail in `m.body`, the caption in `m.caption`), so the label never applied. Live messages already had the rule (`cleanBody()`); `history-page.js` now uses it too (`history_page.test.js`: label without a caption, the caption with one, text messages unchanged; both media cases failed before). Live DB 2026-12-10 with the user's OK: the 10 group photos (153–162) now read `📷 Photo` (backup `backend/backups/wa_auto_prod_2026-12-10_before_f11_text_fix.dump`).
- **F12** ✅ fixed (`fix/lid-short-digits`, the cause behind F10's stray chat): `phoneFormatter.isLid` knew only 15–17 digit LIDs, but WhatsApp also hands out 13–14 digit ones (`3762408186068` = 8801724701657). The worker took it for a phone number (`…@c.us`): history opened the wrong chat (F10), "older messages from the phone" made a fake chat `3762408186068@c.us` (`Chat.find`), and the inbox sync imported it as "+376 2408186068". Now a 12–14 digit id is a LID when it is not a valid international number (libphonenumber; all 399 real chat numbers on the live DB are valid), plus anything with `@lid`; the inbox skips a `@c.us` chat whose number is a LID (`phone_formatter_lid.test.js`). Live DB: 20 customers are keyed by a LID (19 "Unknown"); Rifat was both 6518 (LID, named) and 6519 (number, "Unknown"): fixed by hand 2026-12-10 with the user's OK (6519 named "Rifat Vai", 6518 and the stray conversation `3762408186068` deleted; backup `backend/backups/wa_auto_prod_2026-12-10_before_f12_rifat_fix.dump`). The other 19 LID customers are left (no phone number known).
