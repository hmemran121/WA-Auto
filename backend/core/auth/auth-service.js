/**
 * auth-service.js — passwords, JWTs, sessions (Phase A-2).
 *
 * - Access token: short-lived JWT (15 min). Browsers get it in an HttpOnly cookie.
 * - Refresh token: 30-day JWT stored only as sha256 in user_sessions; ROTATED on every use.
 *   Re-presenting an already-rotated token after a short grace window = token theft ->
 *   every session of that user is revoked.
 * - Every authenticated request re-checks the user's and tenant's status/role from the DB
 *   (cached briefly), so suspensions and role changes apply within seconds, not at token expiry.
 */
'use strict';

const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const path = require('path');
const { query } = require('../database/db-pg');
const { isTestContext } = require('../database/test-db-guard');
const { permissionsForRole } = require('./permissions');
require('dotenv').config({ path: path.join(__dirname, '../../.env'), quiet: true });

const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
const REFRESH_TOKEN_TTL_DAYS = 30;
const REFRESH_REUSE_GRACE_MS = 60 * 1000; // parallel refreshes (two tabs) are not treated as theft
const AUTH_STATE_CACHE_MS = 30 * 1000;

// Values that were hardcoded in this repository's history: anyone with repo access knows them.
const KNOWN_PUBLIC_SECRETS = new Set([
    'wa_auto_enterprise_jwt_secret_key_2026',
    'wa_auto_enterprise_refresh_jwt_secret_key_2026',
]);
const KNOWN_PUBLIC_PASSWORDS = new Set(['Admin@123456']);

class AuthError extends Error {
    constructor(message, status = 401, code = 'AUTH_FAILED') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

/**
 * Production: the secret must be set, >= 32 chars and not a value from the repo history.
 * Development: same checks, but only a loud warning (so a local box keeps booting).
 * Tests: a random per-process secret.
 */
const resolveSecret = (name) => {
    const value = process.env[name] || '';
    if (isTestContext()) return value.length >= 32 ? value : crypto.randomBytes(48).toString('hex');

    const problems = [];
    if (!value) problems.push('not set');
    else if (value.length < 32) problems.push('shorter than 32 characters');
    if (KNOWN_PUBLIC_SECRETS.has(value)) problems.push('equal to a default that is public in the git history');

    if (problems.length === 0) return value;
    const msg = `[AUTH] ${name} is ${problems.join(' and ')}. Generate one with: node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`;
    if (process.env.NODE_ENV === 'production') throw new Error(`${msg} Refusing to start in production.`);
    console.warn(`\n⚠️  ${msg}\n   (allowed only outside production)\n`);
    return value || crypto.randomBytes(48).toString('hex');
};

const JWT_SECRET = resolveSecret('JWT_SECRET');
const JWT_REFRESH_SECRET = resolveSecret('JWT_REFRESH_SECRET');
if (JWT_SECRET === JWT_REFRESH_SECRET) {
    throw new Error('[AUTH] JWT_SECRET and JWT_REFRESH_SECRET must be different.');
}

const sha256 = (value) => crypto.createHash('sha256').update(value).digest('hex');

const hashPassword = async (password) => bcrypt.hash(password, 12);
const comparePassword = async (password, hash) => bcrypt.compare(password, hash);

// Used when the email does not exist, so a failed login takes the same time either way.
const DUMMY_HASH = bcrypt.hashSync(crypto.randomBytes(16).toString('hex'), 12);

/**
 * @param {{ id: string, tenant_id: string|null, role: string, email: string, name: string }} user
 */
const generateTokens = (user) => {
    const payload = { userId: user.id, tenantId: user.tenant_id, role: user.role, email: user.email, name: user.name };
    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: ACCESS_TOKEN_TTL_SECONDS });
    const refreshToken = jwt.sign(
        { userId: user.id, jti: crypto.randomUUID() },
        JWT_REFRESH_SECRET,
        { expiresIn: `${REFRESH_TOKEN_TTL_DAYS}d` }
    );
    const expiresAt = new Date(Date.now() + REFRESH_TOKEN_TTL_DAYS * 24 * 60 * 60 * 1000);
    return { accessToken, refreshToken, expiresAt, accessTokenExpiresIn: ACCESS_TOKEN_TTL_SECONDS };
};

const toPublicUser = (user) => ({
    id: user.id,
    tenantId: user.tenant_id,
    name: user.name,
    email: user.email,
    phone: user.phone,
    role: user.role,
    avatarUrl: user.avatar_url,
    permissions: permissionsForRole(user.role),
});

// ── Per-request auth state (status / role / tenant), briefly cached ─────────────────────────
const authStateCache = new Map();

const getUserAuthState = async (userId) => {
    const cached = authStateCache.get(userId);
    if (cached && cached.expires > Date.now()) return cached.state;
    const res = await query(
        `SELECT u.id, u.role, u.status, u.tenant_id, u.email, u.name, t.status AS tenant_status
         FROM users u LEFT JOIN tenants t ON t.id = u.tenant_id
         WHERE u.id = $1`,
        [userId]
    );
    const state = res.rows[0] || null;
    authStateCache.set(userId, { state, expires: Date.now() + AUTH_STATE_CACHE_MS });
    return state;
};

const invalidateAuthState = (userId) => {
    if (userId) authStateCache.delete(userId);
    else authStateCache.clear();
};

/** Throws AuthError unless the user (and its tenant, for non-superadmins) is active. */
const assertActive = (state) => {
    if (!state) throw new AuthError('User no longer exists', 401, 'USER_GONE');
    if (state.status !== 'active') throw new AuthError(`Account is ${state.status}.`, 401, 'USER_INACTIVE');
    if (state.role !== 'superadmin' && state.tenant_id && state.tenant_status && state.tenant_status !== 'active') {
        throw new AuthError(`Your business workspace is currently ${state.tenant_status}.`, 401, 'TENANT_INACTIVE');
    }
};

// ── Login / refresh / logout ────────────────────────────────────────────────────────────────
const login = async (email, password, ipAddress = '', userAgent = '') => {
    const normalizedEmail = String(email || '').toLowerCase().trim();
    const userRes = await query('SELECT * FROM users WHERE email = $1', [normalizedEmail]);
    const user = userRes.rows[0];

    const isValid = await comparePassword(String(password || ''), user ? user.password_hash : DUMMY_HASH);
    if (!user || !isValid) throw new AuthError('Invalid email or password', 401, 'BAD_CREDENTIALS');

    if (user.status !== 'active') throw new AuthError(`Account is ${user.status}. Please contact platform administrator.`, 401, 'USER_INACTIVE');
    if (user.role !== 'superadmin' && user.tenant_id) {
        const tenantRes = await query('SELECT status FROM tenants WHERE id = $1', [user.tenant_id]);
        if (tenantRes.rows[0] && tenantRes.rows[0].status !== 'active') {
            throw new AuthError(`Your business workspace is currently ${tenantRes.rows[0].status}.`, 401, 'TENANT_INACTIVE');
        }
    }

    const tokens = generateTokens(user);
    await query(
        `INSERT INTO user_sessions (user_id, refresh_token_hash, user_agent, ip_address, expires_at, last_used_at)
         VALUES ($1, $2, $3, $4, $5, NOW())`,
        [user.id, sha256(tokens.refreshToken), String(userAgent).slice(0, 500), String(ipAddress).slice(0, 45), tokens.expiresAt]
    );
    await query('UPDATE users SET last_login_at = NOW(), last_login_ip = $1 WHERE id = $2', [String(ipAddress).slice(0, 45), user.id]);
    invalidateAuthState(user.id);

    return { user: toPublicUser(user), tokens };
};

const revokeAllSessions = async (userId, reason) => {
    await query(
        `UPDATE user_sessions SET is_revoked = TRUE, revoked_reason = $2 WHERE user_id = $1 AND is_revoked = FALSE`,
        [userId, reason]
    );
};

/**
 * Rotates a refresh token. Returns a new token pair; the presented token stops working.
 * @returns {Promise<{ user: object, tokens: object }>}
 */
const refreshAccessToken = async (refreshToken) => {
    let decoded;
    try {
        decoded = jwt.verify(String(refreshToken || ''), JWT_REFRESH_SECRET);
    } catch (e) {
        throw new AuthError('Invalid or expired refresh token', 401, 'REFRESH_INVALID');
    }
    const presentedHash = sha256(refreshToken);

    const current = await query(
        `SELECT id, user_id, is_revoked, expires_at FROM user_sessions
         WHERE user_id = $1 AND refresh_token_hash = $2`,
        [decoded.userId, presentedHash]
    );
    const session = current.rows[0];

    if (!session) {
        // Not the current token. Was it a token that has already been rotated?
        const prev = await query(
            `SELECT id, rotated_at FROM user_sessions WHERE user_id = $1 AND previous_refresh_token_hash = $2`,
            [decoded.userId, presentedHash]
        );
        const rotated = prev.rows[0];
        if (rotated && rotated.rotated_at && Date.now() - new Date(rotated.rotated_at).getTime() < REFRESH_REUSE_GRACE_MS) {
            throw new AuthError('Refresh token already used (concurrent refresh)', 401, 'REFRESH_RACE');
        }
        if (rotated) {
            await revokeAllSessions(decoded.userId, 'reuse_detected');
            console.warn(`[AUTH] Refresh token reuse detected for user ${decoded.userId}. All sessions revoked.`);
        }
        throw new AuthError('Session expired or revoked', 401, 'SESSION_INVALID');
    }
    if (session.is_revoked || new Date(session.expires_at).getTime() <= Date.now()) {
        throw new AuthError('Session expired or revoked', 401, 'SESSION_INVALID');
    }

    // Always re-read (no cache) before issuing new tokens
    invalidateAuthState(session.user_id);
    assertActive(await getUserAuthState(session.user_id));

    const userRes = await query('SELECT * FROM users WHERE id = $1', [session.user_id]);
    const user = userRes.rows[0];
    const tokens = generateTokens(user);

    // Compare-and-swap: only one concurrent refresh can rotate this session
    const rotated = await query(
        `UPDATE user_sessions
            SET previous_refresh_token_hash = refresh_token_hash,
                refresh_token_hash = $3,
                rotated_at = NOW(), last_used_at = NOW(), expires_at = $4
          WHERE id = $1 AND refresh_token_hash = $2 AND is_revoked = FALSE`,
        [session.id, presentedHash, sha256(tokens.refreshToken), tokens.expiresAt]
    );
    if (rotated.rowCount !== 1) throw new AuthError('Refresh token already used (concurrent refresh)', 401, 'REFRESH_RACE');

    return { user: toPublicUser(user), tokens };
};

const logout = async (refreshToken) => {
    if (!refreshToken) return;
    const hash = sha256(refreshToken);
    await query(
        `UPDATE user_sessions SET is_revoked = TRUE, revoked_reason = 'logout'
         WHERE refresh_token_hash = $1 OR previous_refresh_token_hash = $1`,
        [hash]
    );
};

/**
 * Creates the first SuperAdmin when the users table is empty. Requires SUPERADMIN_EMAIL and
 * SUPERADMIN_INITIAL_PASSWORD; never uses a built-in default and never logs the password.
 */
const autoSeedSuperAdmin = async () => {
    try {
        const countRes = await query('SELECT COUNT(*)::int AS count FROM users');
        if (countRes.rows[0].count > 0) return;

        const email = (process.env.SUPERADMIN_EMAIL || '').toLowerCase().trim();
        const password = process.env.SUPERADMIN_INITIAL_PASSWORD || '';
        if (!email || password.length < 12 || KNOWN_PUBLIC_PASSWORDS.has(password)) {
            console.warn('[AUTH-SEED] No users exist, but SUPERADMIN_EMAIL / SUPERADMIN_INITIAL_PASSWORD (>= 12 chars, not a known default) are not set. No SuperAdmin was created.');
            return;
        }
        await query(
            `INSERT INTO users (id, name, email, password_hash, role, status)
             VALUES (gen_random_uuid(), 'Platform SuperAdmin', $1, $2, 'superadmin', 'active')`,
            [email, await hashPassword(password)]
        );
        console.log(`[AUTH-SEED] ✅ Initial SuperAdmin created for ${email}. Change the password after first login and remove SUPERADMIN_INITIAL_PASSWORD from .env.`);
    } catch (err) {
        console.error('[AUTH-SEED] ⚠️ Could not check/seed superadmin (PG might be offline):', err.message);
    }
};

module.exports = {
    AuthError,
    hashPassword,
    comparePassword,
    generateTokens,
    login,
    refreshAccessToken,
    logout,
    revokeAllSessions,
    autoSeedSuperAdmin,
    getUserAuthState,
    invalidateAuthState,
    assertActive,
    toPublicUser,
    JWT_SECRET,
    JWT_REFRESH_SECRET,
    ACCESS_TOKEN_TTL_SECONDS,
    REFRESH_TOKEN_TTL_DAYS,
};
