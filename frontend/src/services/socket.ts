/**
 * The app's single Socket.io connection (same origin: proxied by Vite in dev, nginx in production).
 *
 * Every component must use getSocket() instead of calling io() itself: one connection means one
 * authenticated session on the server (Phase A-4) and no duplicate event deliveries.
 * Authentication rides on the HttpOnly session cookie sent with the same-origin handshake.
 *
 * Reconnect after an expired session (2026-12-03): the access cookie lives 15 minutes. When the
 * backend restarts, the browser reconnects with whatever cookie it has; an expired one makes the
 * server refuse the handshake ("Authentication error"), and socket.io never retries a refused
 * handshake by itself, so the app stayed "Disconnected" although WhatsApp was ready. Now a refused
 * handshake refreshes the session (same single-flight refresh as apiFetch) and connects again.
 * A network error (backend still starting) is retried by socket.io itself.
 */
import { io, Socket } from 'socket.io-client';
import { refreshSession } from './apiClient';

let socket: Socket | null = null;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let authRetries = 0;

const MAX_RETRY_DELAY_MS = 30000;

/** Refreshes the session, then reconnects; backs off while the backend cannot refresh yet. */
const reconnectAfterAuthError = (s: Socket) => {
    if (retryTimer) return; // one retry at a time
    const delay = Math.min(MAX_RETRY_DELAY_MS, 1000 * 2 ** Math.min(authRetries, 5));
    authRetries += 1;
    retryTimer = setTimeout(async () => {
        retryTimer = null;
        if (socket !== s || s.connected) return; // logged out or already back
        await refreshSession(); // a failed refresh logs out through apiFetch's next 401; we just retry later
        if (socket === s && !s.connected) s.connect();
    }, authRetries === 1 ? 0 : delay);
};

export const getSocket = (): Socket => {
    if (!socket) {
        // Same-origin: the HttpOnly session cookie travels with the handshake (no token in JS).
        const s = io({
            path: '/socket.io',
            withCredentials: true,
        });
        s.on('connect', () => { authRetries = 0; });
        s.on('connect_error', (err: Error) => {
            // s.active === false: the server refused the handshake, socket.io will not retry on its own
            if (!s.active || /Authentication error/i.test(err?.message || '')) reconnectAfterAuthError(s);
        });
        socket = s;
    }
    return socket;
};

/** Disconnects and forgets the shared socket (logout / app unmount). */
export const closeSocket = (): void => {
    if (retryTimer) { clearTimeout(retryTimer); retryTimer = null; }
    authRetries = 0;
    if (socket) {
        socket.disconnect();
        socket = null;
    }
};
