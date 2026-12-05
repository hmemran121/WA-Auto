/**
 * One-shot "do this when you open" requests between parts of the app (e.g. the command palette asks the
 * Contacts page to open its Add or Import dialog). The page may not be mounted yet (pages load lazily), so a
 * request waits here until the page takes it; a page already on screen is told through an event.
 */
export type Intent = 'contacts:add' | 'contacts:import';

const INTENT_EVENT = 'wa-auto:intent';
const pending = new Set<Intent>();

/** Ask for an action. The page that handles it runs it now (if mounted) or when it mounts. */
export const requestIntent = (intent: Intent) => {
  pending.add(intent);
  window.dispatchEvent(new CustomEvent(INTENT_EVENT, { detail: intent }));
};

/** Returns true (and forgets it) when this action was requested and not handled yet. */
export const takeIntent = (intent: Intent) => pending.delete(intent);

/** Calls `handler` for the given actions: any that are already waiting, then each new request. */
export const onIntents = (intents: Intent[], handler: (intent: Intent) => void) => {
  intents.forEach((i) => { if (takeIntent(i)) handler(i); });
  const listener = (e: Event) => {
    const intent = (e as CustomEvent<Intent>).detail;
    if (intents.includes(intent) && takeIntent(intent)) handler(intent);
  };
  window.addEventListener(INTENT_EVENT, listener);
  return () => window.removeEventListener(INTENT_EVENT, listener);
};
