// Mutable state shared by the Socket.io hub (server.js today, socket/handlers/* after B-5.4) and the
// HTTP routes. One object instead of top-level `let`s in server.js, so handlers and routes can move
// to their own files without passing `() => waStatus` closures around.

const initialState = () => ({
    // WhatsApp worker status as last reported by the worker ('disconnected', 'qr', 'ready', ...)
    waStatus: { state: 'disconnected', data: null, error: null },
    lastLoggedServiceState: null,

    // Inbox thread sync: in-flight guard, 60 s cooldown, last result, delta cursor (unix seconds)
    inboxRequestAt: 0,
    inboxCompletedAt: 0,
    lastInboxChats: [],
    lastThreadSyncSec: 0,

    // "Load older messages from the phone" rate limits
    olderHistoryLastByChat: new Map(), // chatKey -> last request ms
    olderHistoryWindow: [],            // request times in the last hour

    // Requests waiting for the worker's answer
    mediaRequests: new Map(),   // requestId -> resolve
    deleteRequests: new Map(),  // whatsappId -> [resolve]
    dashboardSends: new Map(),  // correlationId -> timeout
});

const state = initialState();

const getWaStatus = () => state.waStatus;
const setWaStatus = (next) => { state.waStatus = next; return next; };

/** Tests only: back to a fresh state (clears pending timers of dashboard sends). */
const resetHubState = () => {
    for (const t of state.dashboardSends.values()) clearTimeout(t);
    Object.assign(state, initialState());
};

module.exports = { state, getWaStatus, setWaStatus, resetHubState };
