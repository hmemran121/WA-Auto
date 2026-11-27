/**
 * Centralized API Client with JWT Bearer Token Injection
 * EAIOS Enterprise Frontend Standard
 */

/**
 * API base URL. Empty string = same origin: in development the Vite dev server proxies /api,
 * /socket.io and /uploads to the backend (vite.config.ts); in production nginx does the same.
 * Same-origin requests are what lets the backend move to HttpOnly cookies later without CORS.
 * Set VITE_API_BASE_URL only for unusual setups (e.g. the API on another host).
 */
const getApiBaseUrl = (): string => {
    const configured = (import.meta.env.VITE_API_BASE_URL as string | undefined) || '';
    return configured.replace(/\/+$/, '');
};

export const API_BASE_URL = getApiBaseUrl();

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

/**
 * Enhanced fetch wrapper that automatically appends JWT tokens and handles auth errors.
 * Credentials (bearer token, cookies) are only ever sent to our own API, never to other hosts.
 */
export const apiFetch = async (endpoint: string, options: RequestInit = {}): Promise<Response> => {
    const url = /^https?:\/\//i.test(endpoint) ? endpoint : `${API_BASE_URL}${endpoint}`;
    const ownApi = isOwnApiUrl(url);
    const token = ownApi ? localStorage.getItem('wa_access_token') : null;

    const headers: Record<string, string> = {
        'Accept': 'application/json',
        ...(options.headers as Record<string, string> || {})
    };

    if (token && !headers['Authorization']) {
        headers['Authorization'] = `Bearer ${token}`;
    }
    if (ownApi && options.credentials === undefined) {
        options = { ...options, credentials: 'same-origin' };
    }

    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }

    let response = await fetch(url, {
        ...options,
        headers
    });

    // Handle token expiration or invalidation (401 or 403)
    if (ownApi && (response.status === 401 || response.status === 403) && !endpoint.includes('/api/v1/auth/login')) {
        const refreshToken = localStorage.getItem('wa_refresh_token');
        if (refreshToken && !endpoint.includes('/api/v1/auth/refresh')) {
            try {
                const refreshRes = await fetch(`${API_BASE_URL}/api/v1/auth/refresh`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ refreshToken })
                });
                const refreshData = await refreshRes.json();
                if (refreshData.success && refreshData.data?.tokens?.accessToken) {
                    const newAccess = refreshData.data.tokens.accessToken;
                    localStorage.setItem('wa_access_token', newAccess);
                    if (refreshData.data.tokens.refreshToken) {
                        localStorage.setItem('wa_refresh_token', refreshData.data.tokens.refreshToken);
                    }
                    // Re-issue original request with fresh token
                    headers['Authorization'] = `Bearer ${newAccess}`;
                    response = await fetch(url, {
                        ...options,
                        headers
                    });
                    return response;
                }
            } catch (refErr) {
                console.warn('[AUTH] Silent token refresh failed:', refErr);
            }
        }

        // If refresh failed or unavailable, dispatch expiry event
        if (response.status === 401) {
            console.warn('[AUTH] Session expired. Clearing credentials...');
            localStorage.removeItem('wa_access_token');
            localStorage.removeItem('wa_refresh_token');
            localStorage.removeItem('wa_user');
            window.dispatchEvent(new Event('wa_auth_expired'));
        }
    }

    return response;
};

