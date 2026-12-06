# Top header redesign — plan (2026-12-06; phases 1–4 done)

Today (`frontend/src/App.tsx`, `<header className="h-16 bg-white …">`): a menu button, the user's name/role/email,
Settings and Logout. Plain white, hard-coded gray colours (ignores the surface/ink theme tokens), no page title,
no status, no search, no notifications. The WhatsApp connection status hides at the bottom of the sidebar.

Goal: a compact (56–64 px), theme-aware, glass header that tells you where you are, whether the system is
healthy, and gets you anywhere in one keystroke — without taking height from list pages.

## Layout (desktop, left → right)
1. **Menu toggle** + **breadcrumb / page title** (icon + page name from `activeTab`; sub-view when a page
   exposes one, e.g. "Contacts › VIP group"). Animated swap on tab change (fade/slide 150 ms).
2. **Command palette trigger** (centre): a search pill "Search or jump… Ctrl K". Opens a palette:
   pages (filtered by `canSee`), contacts (name/phone), campaigns, quick actions (New campaign, Add contact,
   Import, Open settings). Keyboard first: ↑↓, Enter, Esc; recent items remembered.
3. **Live status cluster**:
   - WhatsApp connection chip (Connected / Connecting / Disconnected, pulsing dot; click → Connect page).
   - Running campaign mini-progress (ring + "42/300", click → progress dialog), from the existing
     `processState` / `campaignExecution`; hidden when idle.
   - Next scheduled campaign countdown (from `scheduledCampaigns`), only when ≤ 1 h away.
4. **Notifications bell** with unread badge: incoming messages (today's toast feed), campaign finished/failed,
   back-orders (`backOrderCount`), AI failover alerts. Dropdown panel, "mark all read", stored per user.
5. **Theme switch** (light / dark / system) using the existing surface/ink tokens.
6. **Profile menu** (avatar + name + role badge): profile, settings, language (বাংলা / English), keyboard
   shortcuts, logout (with confirm). Replaces today's separate Settings and Logout circles.

## Mobile (< 768 px)
Menu · page title · search icon (opens the palette full-screen) · status dot · bell · avatar. Nothing else.

## Motion and polish
- framer-motion: page-title crossfade, badge pop, status-dot pulse, dropdowns scale+fade 120–180 ms.
- Respect `prefers-reduced-motion` (no pulses or slides).
- Glass: `bg-surface-2/70 backdrop-blur border-b border-line`; shadow appears only once the content scrolls.
- Optional thin progress bar along the header's bottom edge while a page or campaign is loading/running.

## Quality bar (international standard)
- Accessibility: every control has a label; focus rings; palette and menus are proper dialogs/menus
  (`role`, `aria-expanded`, focus trap, Esc); contrast ≥ 4.5:1 in both themes.
- Performance: header is its own memoised component (`components/layout/AppHeader.tsx`); the palette and the
  notification panel are lazy-loaded; contact search in the palette is debounced and capped.
- i18n: all strings through one table (Bangla + English).
- No new backend for v1 except an optional notifications endpoint (phase 3).

## Phases (each its own PR)
1. ✅ `AppHeader` component (`components/layout/AppHeader.tsx`, `tabMeta.tsx`): theme tokens, page
   title/breadcrumb, connection chip, clock, full screen, profile menu with logout confirm, scroll shadow,
   reduced motion, mobile layout. **Theme switch moved to its own phase (5):** the app has no dark tokens
   yet and many pages use hard-coded white/gray, so a switch now would give half-dark pages.
2. ✅ Command palette (`components/layout/CommandPalette.tsx`, lazy): Ctrl/⌘ K or the header search; pages,
   actions (new campaign, add/import contacts via `services/intents.ts`, template, connect, settings), contacts
   (name or ≥3 digits → opens the chat), campaigns, recent picks; full-screen on phones.
3. ✅ Live cluster (`LiveCampaignStatus.tsx`): progress ring for the run sending now (click restores the
   minimised progress dialog), next-campaign chip when one starts within the hour. Bell
   (`NotificationBell.tsx`, store `services/notifications.ts`, per user in localStorage, newest 50):
   incoming messages (folded per chat, none for the open chat), run finished/stopped, back-orders up,
   WhatsApp dropped. Not yet: AI-failover alerts (no socket event exists) and history across devices
   (needs a `notifications` table + endpoint).
4. ✅ Polish: loading bar (`TopLoadingBar.tsx`, in-flight `apiFetch` count from `services/netActivity.ts`, shown only
   after 400 ms), shortcuts sheet (`ShortcutsSheet.tsx`, "?" or profile menu / palette), language switch
   (English / বাংলা in the profile menu and palette; table `i18n/strings.ts`, `useT()`, `<html lang>`). Translated:
   header, palette, bell, live status, shortcuts, page names. Page contents are still English.
5. Dark mode: dark values for the surface/ink/mut/line tokens, then a page-by-page pass replacing hard-coded
   `bg-white` / `text-gray-*`; then the light/dark/system switch in the header.

## Checks
Typecheck ratchet, vite build, browser at 1366×768, 1920×1080 and 375 px, light and dark, keyboard-only pass.
