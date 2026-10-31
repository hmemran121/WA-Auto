import React, { createContext, useContext, useState, useEffect } from 'react';
import { AuthUser, AuthTokens } from '../types';
import { API_BASE_URL, apiFetch } from '../services/apiClient';

interface AuthContextType {
    user: AuthUser | null;
    tokens: AuthTokens | null;
    isAuthenticated: boolean;
    isLoading: boolean;
    login: (email: string, password: string) => Promise<{ success: boolean; error?: string }>;
    logout: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
    const [user, setUser] = useState<AuthUser | null>(() => {
        try {
            const saved = localStorage.getItem('wa_user');
            return saved ? JSON.parse(saved) : null;
        } catch {
            return null;
        }
    });

    const [tokens, setTokens] = useState<AuthTokens | null>(() => {
        const access = localStorage.getItem('wa_access_token');
        const refresh = localStorage.getItem('wa_refresh_token');
        return access && refresh ? { accessToken: access, refreshToken: refresh } : null;
    });

    const [isLoading, setIsLoading] = useState<boolean>(true);

    const isAuthenticated = !!(user && tokens?.accessToken);

    // Verify session on mount
    useEffect(() => {
        const verifyAuth = async () => {
            if (!tokens?.accessToken) {
                setIsLoading(false);
                return;
            }

            try {
                const res = await apiFetch('/api/v1/auth/me');
                if (res.ok) {
                    const data = await res.json();
                    if (data.success && data.data?.user) {
                        setUser(data.data.user);
                        localStorage.setItem('wa_user', JSON.stringify(data.data.user));
                    }
                } else {
                    // Token invalid or expired
                    logout();
                }
            } catch (err) {
                console.error('[AUTH] Failed to verify current user session:', err);
            } finally {
                setIsLoading(false);
            }
        };

        verifyAuth();

        const handleAuthExpired = () => {
            setUser(null);
            setTokens(null);
        };

        window.addEventListener('wa_auth_expired', handleAuthExpired);
        return () => window.removeEventListener('wa_auth_expired', handleAuthExpired);
    }, []);

    const login = async (email: string, password: string): Promise<{ success: boolean; error?: string }> => {
        try {
            const res = await fetch(`${API_BASE_URL}/api/v1/auth/login`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ email, password })
            });

            const data = await res.json();

            if (!res.ok || !data.success) {
                return { success: false, error: data.error || 'Login failed. Please check credentials.' };
            }

            const { user: loggedInUser, tokens: newTokens } = data.data;

            setUser(loggedInUser);
            setTokens(newTokens);

            localStorage.setItem('wa_user', JSON.stringify(loggedInUser));
            localStorage.setItem('wa_access_token', newTokens.accessToken);
            localStorage.setItem('wa_refresh_token', newTokens.refreshToken);

            return { success: true };
        } catch (err: any) {
            const errorMsg = err?.message === 'Failed to fetch'
                ? 'সার্ভার (Port 3001)-এর সাথে সংযোগ করা যায়নি। দয়া করে নিশ্চিত করুন ব্যাকএন্ড সার্ভার চালু রয়েছে।'
                : (err?.message || 'লগইন সার্ভারের সাথে সংযোগ করতে ত্রুটি হয়েছে।');
            return { success: false, error: errorMsg };
        }
    };

    const logout = async () => {
        try {
            const refreshToken = localStorage.getItem('wa_refresh_token');
            if (refreshToken) {
                await fetch(`${API_BASE_URL}/api/v1/auth/logout`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ refreshToken })
                });
            }
        } catch (e) {
            console.warn('[AUTH] Logout API call failed, clearing local state anyway');
        } finally {
            setUser(null);
            setTokens(null);
            localStorage.removeItem('wa_user');
            localStorage.removeItem('wa_access_token');
            localStorage.removeItem('wa_refresh_token');
        }
    };

    return (
        <AuthContext.Provider value={{ user, tokens, isAuthenticated, isLoading, login, logout }}>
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

