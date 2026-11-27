import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { AuthUser } from '../types';
import { API_BASE_URL, apiFetch, AUTH_EXPIRED_EVENT } from '../services/apiClient';
import { closeSocket } from '../services/socket';

/**
 * Session state (Phase A-2): the session itself lives in HttpOnly cookies set by the backend.
 * The browser only keeps a non-sensitive profile copy ('wa_user') for a fast first paint; the
 * real check is GET /api/v1/auth/me on load.
 */
interface AuthContextType {
    user: AuthUser | null;
    isAuthenticated: boolean;
    isLoading: boolean;
    login: (email: string, password: string) => Promise<{ success: boolean; error?: string }>;
    logout: () => Promise<void>;
    /** True if the current user has the given capability (see backend core/auth/permissions.js). */
    can: (permission: string) => boolean;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const PROFILE_KEY = 'wa_user';

const readCachedProfile = (): AuthUser | null => {
    try {
        const saved = localStorage.getItem(PROFILE_KEY);
        return saved ? JSON.parse(saved) : null;
    } catch {
        return null;
    }
};

const cacheProfile = (user: AuthUser | null) => {
    try {
        if (user) localStorage.setItem(PROFILE_KEY, JSON.stringify(user));
        else localStorage.removeItem(PROFILE_KEY);
    } catch {
        /* storage unavailable */
    }
};

/** /me returns snake_case DB columns; normalise to the AuthUser shape. */
const toAuthUser = (u: any): AuthUser => ({
    id: u.id,
    name: u.name,
    email: u.email,
    phone: u.phone ?? undefined,
    role: u.role,
    tenantId: u.tenantId ?? u.tenant_id ?? undefined,
    businessName: u.businessName ?? u.business_name ?? undefined,
    avatarUrl: u.avatarUrl ?? u.avatar_url ?? undefined,
    permissions: Array.isArray(u.permissions) ? u.permissions : [],
});

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<AuthUser | null>(readCachedProfile);
    const [isLoading, setIsLoading] = useState<boolean>(true);

    const clearSession = useCallback(() => {
        setUser(null);
        cacheProfile(null);
        closeSocket();
    }, []);

    // Verify the cookie session on mount (apiFetch refreshes it once if the access token expired)
    useEffect(() => {
        let cancelled = false;
        const verifyAuth = async () => {
            try {
                const res = await apiFetch('/api/v1/auth/me');
                if (cancelled) return;
                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.data?.user) {
                        const me = toAuthUser(data.data.user);
                        setUser(me);
                        cacheProfile(me);
                    }
                } else if (res.status === 401) {
                    clearSession();
                }
            } catch (err) {
                console.error('[AUTH] Failed to verify current user session:', err);
            } finally {
                if (!cancelled) setIsLoading(false);
            }
        };

        verifyAuth();

        window.addEventListener(AUTH_EXPIRED_EVENT, clearSession);
        return () => {
            cancelled = true;
            window.removeEventListener(AUTH_EXPIRED_EVENT, clearSession);
        };
    }, [clearSession]);

    const login = async (email: string, password: string): Promise<{ success: boolean; error?: string }> => {
        try {
            const res = await fetch(`${API_BASE_URL}/api/v1/auth/login`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' },
                body: JSON.stringify({ email, password })
            });

            const data = await res.json();

            if (!res.ok || !data.success) {
                return { success: false, error: data.error || 'Login failed. Please check credentials.' };
            }

            // The session is in HttpOnly cookies now; tokens in the body are for API clients and are ignored here.
            const loggedInUser = toAuthUser(data.data.user);
            setUser(loggedInUser);
            cacheProfile(loggedInUser);
            return { success: true };
        } catch (err: any) {
            const errorMsg = err?.message === 'Failed to fetch'
                ? 'সার্ভারের সাথে সংযোগ করা যায়নি। দয়া করে নিশ্চিত করুন ব্যাকএন্ড সার্ভার চালু রয়েছে।'
                : (err?.message || 'লগইন সার্ভারের সাথে সংযোগ করতে ত্রুটি হয়েছে।');
            return { success: false, error: errorMsg };
        }
    };

    const logout = async () => {
        try {
            await fetch(`${API_BASE_URL}/api/v1/auth/logout`, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'X-Requested-With': 'XMLHttpRequest' },
            });
        } catch (e) {
            console.warn('[AUTH] Logout API call failed, clearing local state anyway');
        } finally {
            clearSession();
        }
    };

    const can = useCallback((permission: string) => !!user?.permissions?.includes(permission), [user]);

    return (
        <AuthContext.Provider value={{ user, isAuthenticated: !!user, isLoading, login, logout, can }}>
            {children}
        </AuthContext.Provider>
    );
};

export const useAuth = () => {
    const context = useContext(AuthContext);
    if (!context) {
        throw new Error('useAuth must be used within an AuthProvider');
    }
    return context;
};
