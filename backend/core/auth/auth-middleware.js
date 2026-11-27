/**
 * auth-middleware.js — authentication, CSRF guard and permission checks (Phase A-2/A-3).
 */
'use strict';

const jwt = require('jsonwebtoken');
const { JWT_SECRET, getUserAuthState, assertActive } = require('./auth-service');
const { hasPermission, permissionsForRole } = require('./permissions');
const { parseCookies, ACCESS_COOKIE } = require('./cookies');

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Bearer header wins (API clients, tests); otherwise the HttpOnly cookie (browser). */
const extractToken = (headers) => {
    const authHeader = headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) return { token: authHeader.slice(7), source: 'bearer' };
    const cookieToken = parseCookies(headers.cookie)[ACCESS_COOKIE];
    if (cookieToken) return { token: cookieToken, source: 'cookie' };
    return { token: null, source: null };
};

/**
 * Verifies a token and loads the CURRENT role/tenant/status from the DB (cached ~30 s).
 * @returns {Promise<object>} req.user shape
 */
const resolveUser = async (token) => {
    let decoded;
    try {
        decoded = jwt.verify(token, JWT_SECRET);
    } catch (err) {
        const e = new Error(err.name === 'TokenExpiredError' ? 'Access token expired.' : 'Access token is invalid.');
        e.status = 401;
        throw e;
    }
    const state = await getUserAuthState(decoded.userId);
    assertActive(state); // throws AuthError (401) for deleted/suspended users or tenants
    return {
        userId: state.id,
        tenantId: state.tenant_id,
        role: state.role,
        email: state.email,
        name: state.name,
        permissions: permissionsForRole(state.role),
    };
};

/**
 * Express middleware: requires a valid access token (bearer or cookie).
 * Cookie-authenticated writes must carry `X-Requested-With: XMLHttpRequest` (CSRF guard: a
 * cross-site form or <img> cannot set custom headers, and CORS blocks cross-site fetch with it).
 */
const authenticateToken = async (req, res, next) => {
    const { token, source } = extractToken(req.headers);
    if (!token) return res.status(401).json({ success: false, error: 'Authentication required.', code: 'NO_TOKEN' });

    if (source === 'cookie' && !SAFE_METHODS.has(req.method) && req.headers['x-requested-with'] !== 'XMLHttpRequest') {
        return res.status(403).json({ success: false, error: 'Missing X-Requested-With header (CSRF protection).', code: 'CSRF' });
    }

    try {
        req.user = await resolveUser(token);
        req.authSource = source;
        req.tenantId = req.user.tenantId;

        // SuperAdmin may operate inside a specific tenant
        const requestedTenant = req.headers['x-tenant-id'];
        if (req.user.role === 'superadmin' && requestedTenant) {
            if (!UUID_RE.test(String(requestedTenant))) {
                return res.status(400).json({ success: false, error: 'Invalid x-tenant-id header.' });
            }
            req.tenantId = String(requestedTenant);
        }
        return next();
    } catch (err) {
        return res.status(err.status || 401).json({ success: false, error: err.message, code: err.code || 'TOKEN_INVALID' });
    }
};

/** Role check kept for the SuperAdmin control plane. Prefer requirePermission elsewhere. */
const requireRole = (allowedRoles) => {
    const roles = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ success: false, error: 'Authentication required' });
        if (req.user.role === 'superadmin' || roles.includes(req.user.role)) return next();
        return res.status(403).json({ success: false, error: 'You do not have access to this action.', code: 'FORBIDDEN' });
    };
};

/** Capability check (see permissions.js). Returns 403 without revealing the user's role. */
const requirePermission = (permission) => {
    hasPermission('superadmin', permission); // throws at startup for typos
    return (req, res, next) => {
        if (!req.user) return res.status(401).json({ success: false, error: 'Authentication required' });
        if (hasPermission(req.user.role, permission)) return next();
        return res.status(403).json({ success: false, error: 'You do not have access to this action.', code: 'FORBIDDEN', permission });
    };
};

/**
 * Socket.io handshake authentication: handshake `auth.token`, Authorization header, or the
 * HttpOnly cookie sent with the same-origin handshake. (Registered in Phase A-4.)
 */
const socketAuthMiddleware = async (socket, next) => {
    const headers = socket.handshake.headers || {};
    const token = socket.handshake.auth?.token || extractToken(headers).token;
    if (!token) return next(new Error('Authentication error: Token required for WebSocket connection'));
    try {
        socket.user = await resolveUser(token);
        if (socket.user.tenantId) socket.join(`tenant:${socket.user.tenantId}`);
        if (socket.user.role === 'superadmin') socket.join('role:superadmin');
        return next();
    } catch (err) {
        return next(new Error(`Authentication error: ${err.message}`));
    }
};

module.exports = {
    authenticateToken,
    requireRole,
    requirePermission,
    socketAuthMiddleware,
    extractToken,
    resolveUser,
};
