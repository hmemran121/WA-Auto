/**
 * cookies.js — HttpOnly auth cookies (Phase A-2). No dependency: tiny parser + Set-Cookie writer.
 *
 *   wa_at  access token   Path=/                    15 min
 *   wa_rt  refresh token  Path=/api/v1/auth          30 days (only sent to the auth endpoints)
 *
 * HttpOnly: page JavaScript (and therefore XSS) cannot read them. SameSite=Lax: not sent on
 * cross-site POST/PUT/PATCH/DELETE. Secure: on in production (HTTPS behind nginx).
 */
'use strict';

const ACCESS_COOKIE = 'wa_at';
const REFRESH_COOKIE = 'wa_rt';
const REFRESH_COOKIE_PATH = '/api/v1/auth';

const parseCookies = (header) => {
    const out = {};
    if (!header) return out;
    for (const part of String(header).split(';')) {
        const idx = part.indexOf('=');
        if (idx < 0) continue;
        const key = part.slice(0, idx).trim();
        if (!key || out[key] !== undefined) continue;
        try {
            out[key] = decodeURIComponent(part.slice(idx + 1).trim());
        } catch (e) {
            out[key] = part.slice(idx + 1).trim();
        }
    }
    return out;
};

const isSecureRequest = (req) =>
    process.env.NODE_ENV === 'production' || req.secure || req.headers['x-forwarded-proto'] === 'https';

const serialize = (name, value, { maxAgeSeconds, path, secure }) => {
    const parts = [`${name}=${encodeURIComponent(value)}`, `Path=${path}`, 'HttpOnly', 'SameSite=Lax'];
    if (maxAgeSeconds !== undefined) parts.push(`Max-Age=${Math.max(0, Math.floor(maxAgeSeconds))}`);
    if (secure) parts.push('Secure');
    return parts.join('; ');
};

const appendSetCookie = (res, cookie) => {
    const prev = res.getHeader('Set-Cookie');
    res.setHeader('Set-Cookie', prev ? [].concat(prev, cookie) : [cookie]);
};

/** @param {{ accessToken: string, refreshToken: string, accessTokenExpiresIn: number, expiresAt: Date }} tokens */
const setAuthCookies = (req, res, tokens) => {
    const secure = isSecureRequest(req);
    appendSetCookie(res, serialize(ACCESS_COOKIE, tokens.accessToken, { maxAgeSeconds: tokens.accessTokenExpiresIn, path: '/', secure }));
    appendSetCookie(res, serialize(REFRESH_COOKIE, tokens.refreshToken, {
        maxAgeSeconds: (new Date(tokens.expiresAt).getTime() - Date.now()) / 1000,
        path: REFRESH_COOKIE_PATH,
        secure,
    }));
};

const clearAuthCookies = (req, res) => {
    const secure = isSecureRequest(req);
    appendSetCookie(res, serialize(ACCESS_COOKIE, '', { maxAgeSeconds: 0, path: '/', secure }));
    appendSetCookie(res, serialize(REFRESH_COOKIE, '', { maxAgeSeconds: 0, path: REFRESH_COOKIE_PATH, secure }));
};

module.exports = {
    ACCESS_COOKIE,
    REFRESH_COOKIE,
    REFRESH_COOKIE_PATH,
    parseCookies,
    setAuthCookies,
    clearAuthCookies,
};
