/**
 * /api/v1/auth — login, refresh, logout, me, staff creation (Phase A-2/A-3).
 *
 * Browsers: tokens travel only in HttpOnly cookies. A cookie-based refresh never returns tokens
 * in the body, so page JavaScript (or an XSS payload) cannot obtain them.
 * API clients/tests: may send the refresh token in the body and get tokens back in the body.
 */
'use strict';

const express = require('express');
const router = express.Router();
const authService = require('./auth-service');
const { authenticateToken, requirePermission } = require('./auth-middleware');
const { ASSIGNABLE_ROLES, permissionsForRole } = require('./permissions');
const { parseCookies, setAuthCookies, clearAuthCookies, REFRESH_COOKIE } = require('./cookies');
const { createLimiter } = require('./rate-limit');
const { query } = require('../database/db-pg');

const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const perIpLimiter = createLimiter({ windowMs: LOGIN_WINDOW_MS, max: 50 });
const perAccountLimiter = createLimiter({ windowMs: LOGIN_WINDOW_MS, max: 10 });

const clientIp = (req) => req.ip || req.socket.remoteAddress || '';

/**
 * CSRF guard for the public auth endpoints: when the refresh token arrives via the HttpOnly cookie
 * (browser), require the same X-Requested-With header every other cookie-authenticated write needs.
 */
const rejectCookieWithoutCsrfHeader = (req, res) => {
    if (req.headers['x-requested-with'] === 'XMLHttpRequest') return false;
    res.status(403).json({ success: false, error: 'Missing X-Requested-With header (CSRF protection).', code: 'CSRF' });
    return true;
};

const sendAuthError = (res, err) => {
    const status = err instanceof authService.AuthError ? err.status : 500;
    const message = status === 500 ? 'Authentication service error.' : err.message;
    if (status === 500) console.error('[AUTH] Unexpected error:', err);
    return res.status(status).json({ success: false, error: message, code: err.code });
};

/** POST /api/v1/auth/login */
router.post('/login', async (req, res) => {
    const { email, password } = req.body || {};
    if (!email || !password) {
        return res.status(400).json({ success: false, error: 'Email and password are required' });
    }

    const ip = clientIp(req);
    const accountKey = `${ip}|${String(email).toLowerCase().trim()}`;
    const ipCheck = perIpLimiter.hit(ip);
    const accountCheck = perAccountLimiter.hit(accountKey);
    if (!ipCheck.allowed || !accountCheck.allowed) {
        const retry = Math.max(ipCheck.retryAfterSeconds, accountCheck.retryAfterSeconds);
        res.setHeader('Retry-After', String(retry));
        return res.status(429).json({ success: false, error: `Too many login attempts. Try again in ${Math.ceil(retry / 60)} minute(s).`, code: 'RATE_LIMITED' });
    }

    try {
        const result = await authService.login(email, password, ip, req.headers['user-agent'] || '');
        perAccountLimiter.reset(accountKey);
        setAuthCookies(req, res, result.tokens);
        return res.json({
            success: true,
            message: 'Login successful',
            // tokens are also returned for API clients/tests; the web app ignores them (cookies only)
            data: { user: result.user, tokens: result.tokens },
        });
    } catch (err) {
        return sendAuthError(res, err);
    }
});

/** POST /api/v1/auth/refresh — rotates the refresh token */
router.post('/refresh', async (req, res) => {
    const bodyToken = req.body && req.body.refreshToken;
    const cookieToken = parseCookies(req.headers.cookie)[REFRESH_COOKIE];
    const refreshToken = bodyToken || cookieToken;
    if (!refreshToken) return res.status(401).json({ success: false, error: 'Refresh token is required', code: 'NO_REFRESH' });
    if (!bodyToken && rejectCookieWithoutCsrfHeader(req, res)) return undefined;

    try {
        const result = await authService.refreshAccessToken(refreshToken);
        setAuthCookies(req, res, result.tokens);
        if (bodyToken) {
            return res.json({ success: true, data: { user: result.user, tokens: result.tokens } });
        }
        return res.json({ success: true, data: { user: result.user } });
    } catch (err) {
        if (!bodyToken && err.code !== 'REFRESH_RACE') clearAuthCookies(req, res);
        return sendAuthError(res, err);
    }
});

/** POST /api/v1/auth/logout — works with an expired access token */
router.post('/logout', async (req, res) => {
    try {
        const bodyToken = req.body && req.body.refreshToken;
        const refreshToken = bodyToken || parseCookies(req.headers.cookie)[REFRESH_COOKIE];
        if (!bodyToken && refreshToken && rejectCookieWithoutCsrfHeader(req, res)) return undefined;
        if (refreshToken) await authService.logout(refreshToken);
        clearAuthCookies(req, res);
        return res.json({ success: true, message: 'Logged out successfully' });
    } catch (err) {
        clearAuthCookies(req, res);
        return sendAuthError(res, err);
    }
});

/** GET /api/v1/auth/me */
router.get('/me', authenticateToken, async (req, res) => {
    try {
        const userRes = await query(`
            SELECT u.id, u.tenant_id, u.name, u.email, u.phone, u.role, u.status, u.avatar_url,
                   t.business_name, t.plan_tier, t.monthly_msg_limit, t.current_month_usage
            FROM users u
            LEFT JOIN tenants t ON t.id = u.tenant_id
            WHERE u.id = $1
        `, [req.user.userId]);

        if (userRes.rows.length === 0) return res.status(404).json({ success: false, error: 'User not found' });
        const user = { ...userRes.rows[0], permissions: permissionsForRole(userRes.rows[0].role) };
        return res.json({ success: true, data: { user } });
    } catch (err) {
        return sendAuthError(res, err);
    }
});

/**
 * POST /api/v1/auth/register-staff
 * Managers create operators/accountants in their own tenant; SuperAdmins may create any role
 * in any tenant. (Previously the role came straight from the body: a manager could create a
 * superadmin.)
 */
router.post('/register-staff', authenticateToken, requirePermission('staff.manage'), async (req, res) => {
    try {
        const { name, email, phone, password, role = 'operator' } = req.body || {};

        if (!name || !email || !password) {
            return res.status(400).json({ success: false, error: 'Name, email, and password are required' });
        }
        if (String(password).length < 10) {
            return res.status(400).json({ success: false, error: 'Password must be at least 10 characters' });
        }
        const allowed = ASSIGNABLE_ROLES[req.user.role] || [];
        if (!allowed.includes(role)) {
            return res.status(403).json({ success: false, error: `You cannot create users with role "${role}".`, code: 'ROLE_NOT_ASSIGNABLE' });
        }

        const targetTenantId = req.user.role === 'superadmin' && req.body.tenantId ? req.body.tenantId : req.user.tenantId;
        if (role !== 'superadmin' && !targetTenantId) {
            return res.status(400).json({ success: false, error: 'tenantId is required for non-superadmin staff' });
        }

        const hash = await authService.hashPassword(password);
        const newStaff = await query(`
            INSERT INTO users (id, tenant_id, name, email, phone, password_hash, role, status)
            VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'active')
            RETURNING id, name, email, phone, role, status, created_at;
        `, [role === 'superadmin' ? null : targetTenantId, name, String(email).toLowerCase().trim(), phone || null, hash, role]);

        return res.json({ success: true, message: 'Staff user created successfully', data: { staff: newStaff.rows[0] } });
    } catch (err) {
        if (err.message && (err.message.includes('unique constraint') || err.message.includes('users_email_key'))) {
            return res.status(409).json({ success: false, error: 'Email already registered' });
        }
        return sendAuthError(res, err);
    }
});

module.exports = router;
