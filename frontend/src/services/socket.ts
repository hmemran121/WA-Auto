/**
 * The app's single Socket.io connection (same origin: proxied by Vite in dev, nginx in production).
 *
 * Every component must use getSocket() instead of calling io() itself: one connection means one
 * authenticated session on the server (Phase A-4) and no duplicate event deliveries.
 * The auth callback is evaluated on every (re)connect, so a refreshed access token is picked up.
 */
import { io, Socket } from 'socket.io-client';

let socket: Socket | null = null;

export const getSocket = (): Socket => {
    if (!socket) {
        socket = io({
            path: '/socket.io',
            withCredentials: true,
            auth: (cb) => cb({ token: localStorage.getItem('wa_access_token') || undefined }),
        });
    }
    return socket;
};

/** Disconnects and forgets the shared socket (logout / app unmount). */
export const closeSocket = (): void => {
    if (socket) {
        socket.disconnect();
        socket = null;
    }
};
