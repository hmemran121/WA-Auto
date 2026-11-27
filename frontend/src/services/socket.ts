/**
 * The app's single Socket.io connection (same origin: proxied by Vite in dev, nginx in production).
 *
 * Every component must use getSocket() instead of calling io() itself: one connection means one
 * authenticated session on the server (Phase A-4) and no duplicate event deliveries.
 * Authentication rides on the HttpOnly session cookie sent with the same-origin handshake.
 */
import { io, Socket } from 'socket.io-client';

let socket: Socket | null = null;

export const getSocket = (): Socket => {
    if (!socket) {
        // Same-origin: the HttpOnly session cookie travels with the handshake (no token in JS).
        socket = io({
            path: '/socket.io',
            withCredentials: true,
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
