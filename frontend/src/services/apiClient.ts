/**
 * Centralized API Client with JWT Bearer Token Injection
 * EAIOS Enterprise Frontend Standard
 */

const getApiBaseUrl = (): string => {
    if (typeof window === 'undefined') return 'http://localhost:3001';
    const hostname = window.location.hostname || 'localhost';
    // In local development, call backend port 3001 on the same hostname
    if (window.location.port === '3000' || window.location.port === '5173') {
        return `http://${hostname}:3001`;
    }
    return '';
};

export const API_BASE_URL = getApiBaseUrl();

/**
 * Enhanced fetch wrapper that automatically appends JWT tokens and handles auth errors
 */
export const apiFetch = async (endpoint: string, options: RequestInit = {}): Promise<Response> => {
    const url = endpoint.startsWith('http') ? endpoint : `${API_BASE_URL}${endpoint}`;
    const token = localStorage.getItem('wa_access_token');

    const headers: Record<string, string> = {
        'Accept': 'application/json',
        ...(options.headers as Record<string, string> || {})
    };

    if (token && !headers['Authorization']) {
        headers['Authorization'] = `Bearer ${token}`;
    }

    if (!(options.body instanceof FormData) && !headers['Content-Type']) {
        headers['Content-Type'] = 'application/json';
    }

    let response = await fetch(url, {
        ...options,
        headers
    });

    // Handle token expiration or invalidation (401 or 403)
    if ((response.status === 401 || response.status === 403) && !endpoint.includes('/api/v1/auth/login')) {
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

