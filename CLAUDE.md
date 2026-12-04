# WA-Auto — rules for Claude (laptop + cloud sessions)

## Start here
- Read `docs/NOW.md` first (≤ 15 lines). It names the one plan file to read next.
- Rules/decisions only when unsure: `docs/REMEDIATION_HANDOFF.md`.
- History: `grep -i <word> docs/HISTORY.md`, then `git show <hash>` — never read it whole.

## Talking to the user
- The user writes in Bangla — reply in Bangla (technical terms may stay English).
- "কোনো কোড লিখবে না" = analysis only: investigate and report, no edits.

## Git workflow (laptop desktop app + web/mobile cloud)
- GitHub (`origin`) is the single source of truth. Pull before starting, push when done.
- `main` is the trunk: always the current, running code. (`chore/phase0-safety-rails` is retired;
  main was fast-forwarded to it on 2026-12-04.)
- New work: branch off `main`, push the branch, open a PR into `main`. Never push to `main`
  directly or force-push. The user merges.
- Never commit `.env*`, `*.db`, `backend/.wwebjs_auth*`, or `.claude/`.

## Cloud sessions have no secrets or live services
- No `.env`, no Postgres, no WhatsApp session in the cloud: write code, tests and docs only.
- Never run migrations against `wa_auto_prod` from the cloud; write the migration file and
  note in `docs/NOW.md` that it needs applying on the laptop.

## Laptop-only safety (live server)
- Hub + WhatsApp worker run under nodemon on ports 3000/3001 in the user's terminal. Do not start
  other servers on those ports.
- Each backend save restarts nodemon. Editing `whatsapp-service.js`, its local requires,
  `package.json` or nodemon configs restarts the WhatsApp worker: batch those edits into one step
  and wait for `[WA-Service] READY` before the next, or the session can log out (QR re-scan).
- Never touch `backend/.wwebjs_auth`. Keep `wa_auto_test` isolated; leave `test-db-guard.js` as is.

## Checkpoints
- Update `docs/NOW.md` (active step, last commit, waiting/blockers) at every checkpoint.
- Verify with `npm test`, the frontend typecheck ratchet and the vite build.
