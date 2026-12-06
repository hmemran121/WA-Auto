import { useSyncExternalStore } from 'react';

/**
 * How many API requests are in flight (apiFetch counts them). The header's loading bar reads it, so a slow
 * page or save shows progress without every page wiring its own spinner.
 */
let inFlight = 0;
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((l) => l());

export const beginRequest = () => { inFlight += 1; emit(); };
export const endRequest = () => { inFlight = Math.max(0, inFlight - 1); emit(); };

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const get = () => inFlight;

/** Number of API requests running now. */
export const useInFlightRequests = () => useSyncExternalStore(subscribe, get, get);
