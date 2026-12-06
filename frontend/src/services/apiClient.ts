/**
 * Centralized API client (Phase A-2/A-3).
 *
 * Auth lives in HttpOnly cookies set by the backend (wa_at access token, wa_rt refresh token),
 * so no token is ever stored in localStorage or readable by page JavaScript.
 * Requests in flight are counted (services/netActivity.ts) for the header's loading bar.
 * - Every request to our own API is same-origin with credentials and `X-Requested-With`
 *   (the backend requires that header on cookie-authenticated writes: CSRF protection).
 * - Only a 401 triggers a token refresh; a 403 is a real permission denial and is returned as is.
 * - Refresh is single-flight: parallel 401s share ONE refresh call (the refresh token rotates on
 *   every use, and replaying an old one is treated as token theft by the server).
 */

import { beginRequest, endRequest } from './netActivity';

/**
 * API base URL. Empty string = same origin: in development the Vite dev server proxies /api,
 * /socket.io and /uploads to the backend (vite.config.ts); in production nginx does the same.
 * Set VITE_API_BASE_URL only for unusual setups (e.g. the API on another host).
 */
const getApiBaseUrl = (): string => {
    const configured = (import.meta.env.VITE_API_BASE_URL as string | undefined) || '';
    return configured.replace(/\/+$/, '');
};

export const API_BASE_URL = getApiBaseUrl();

/** Event dispatched when the session cannot be refreshed (AuthContext logs the user out). */
export const AUTH_EXPIRED_EVENT = 'wa_auth_expired';

// Tokens from the pre-cookie version are no longer used; remove them so they cannot leak.
try {
    localStorage.removeItem('wa_access_token');
    localStorage.removeItem('wa_refresh_token');
} catch {
    /* storage unavailable */
}

/** True when `url` points at our own API (relative, same origin, or the configured base URL). */
const isOwnApiUrl = (url: string): boolean => {
    if (!/^https?:\/\//i.test(url)) return true; // relative URL
    if (API_BASE_URL && url.startsWith(API_BASE_URL)) return true;
    try {
        return typeof window !== 'undefined' && new URL(url).origin === window.location.origin;
    } catch {
        return false;
    }
};

const AUTH_ENDPOINTS_WITHOUT_REFRESH = ['/api/v1/auth/login', '/api/v1/auth/refresh', '/api/v1/auth/logout'];

let refreshInFlight: Promise<boolean> | null = null;

/** Rotates the session via the HttpOnly refresh cookie. Resolves true when a new session exists. */
export const refreshSession = (): Promise<boolean> => {
    if (!refreshInFlight) {
        refreshInFlight = (async () => {
            try {
                const res = await fetch(`${API_BASE_URL}/api/v1/auth/refresh`, {
                    method: 'POST',
                    credentials: 'same-origin',
                    headers: { 'Accept': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                });
                return res.ok;
            } catch {
                return false;
            } finally {
                // Let callers that arrive right after this one reuse the result briefly
                setTimeout(() => { refreshInFlight = null; }, 0);
            }
        })();
    }
    return refreshInFlight;
};

/**
 * fetch() for our API: cookies + CSRF header, transparent refresh-and-retry on 401.
 * Credentials and the CSRF header are only ever sent to our own API, never to other hosts.
 */
export const apiFetch = async (endpoint: string, options: RequestInit = {}): Promise<Response> => {
    const url = /^https?:\/\//i.test(endpoint) ? endpoint : `${API_BASE_URL}${endpoint}`;
    const ownApi = isOwnApiUrl(url);

    const headers: Record<string, string> = {
        'Accept': 'application/json',
        ...(options.headers as Record<string, string> || {})
    };
    if (!(options.body instanceof FormData) && options.body !== undefined && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }
    if (ownApi) headers['X-Requested-With'] = 'XMLHttpRequest';

    const init: RequestInit = { ...options, headers };
    if (ownApi && init.credentials === undefined) init.credentials = 'same-origin';

    beginRequest();
    try {
        return await sendWithRefresh(endpoint, url, init, ownApi);
    } finally {
        endRequest();
    }
};

/** The request, and on a 401 one session refresh and a retry (see apiFetch). */
const sendWithRefresh = async (endpoint: string, url: string, init: RequestInit, ownApi: boolean): Promise<Response> => {
    let response = await fetch(url, init);

    const isAuthEndpoint = AUTH_ENDPOINTS_WITHOUT_REFRESH.some((p) => endpoint.includes(p));
    if (ownApi && response.status === 401 && !isAuthEndpoint) {
        const refreshed = await refreshSession();
        if (refreshed) {
            response = await fetch(url, init);
        }
        if (!refreshed || response.status === 401) {
            console.warn('[AUTH] Session expired. Please sign in again.');
            window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
        }
    }

    return response;
};

/**
 * Random key for idempotent writes (Phase A-8). Generate one per user intent (e.g. one "Collect"
 * submit) and reuse it on retries/double-clicks, so the server records the action only once.
 * crypto.randomUUID needs a secure context; getRandomValues works everywhere.
 */
export const newIdempotencyKey = (): string => {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
    const bytes = new Uint8Array(16);
    crypto.getRandomValues(bytes);
    return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};
