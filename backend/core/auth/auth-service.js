const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const { query } = require('../database/db-pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

const JWT_SECRET = process.env.JWT_SECRET || 'wa_auto_enterprise_jwt_secret_key_2026';
const JWT_REFRESH_SECRET = process.env.JWT_REFRESH_SECRET || 'wa_auto_enterprise_refresh_jwt_secret_key_2026';
const ACCESS_TOKEN_EXPIRY = '7d'; // 7 days (Enterprise session stability, prevents premature UI lockouts)
const REFRESH_TOKEN_EXPIRY_DAYS = 30; // 30 days

/**
 * Hash password securely with bcrypt
 * @param {string} password 
 * @returns {Promise<string>}
 */
const hashPassword = async (password) => {
    const salt = await bcrypt.genSalt(12);
    return bcrypt.hash(password, salt);
};

/**
 * Compare plain password with bcrypt hash
 * @param {string} password 
 * @param {string} hash 
 * @returns {Promise<boolean>}
 */
const comparePassword = async (password, hash) => {
    return bcrypt.compare(password, hash);
};

/**
 * Generate Access Token & Refresh Token pair
 * @param {object} user 
 * @returns {{ accessToken: string, refreshToken: string, expiresAt: Date }}
 */
const generateTokens = (user) => {
    const payload = {
        userId: user.id,
        tenantId: user.tenant_id,
        role: user.role,
        email: user.email,
        name: user.name
    };

    const accessToken = jwt.sign(payload, JWT_SECRET, { expiresIn: ACCESS_TOKEN_EXPIRY });
    const refreshToken = jwt.sign({ userId: user.id }, JWT_REFRESH_SECRET, { expiresIn: `${REFRESH_TOKEN_EXPIRY_DAYS}d` });

    const expiresAt = new Date();
    expiresAt.setDate(expiresAt.getDate() + REFRESH_TOKEN_EXPIRY_DAYS);

    return { accessToken, refreshToken, expiresAt };
};

/**
 * Login user and create session
 * @param {string} email 
 * @param {string} password 
 * @param {string} ipAddress 
 * @param {string} userAgent 
 * @returns {Promise<object>}
 */
const login = async (email, password, ipAddress = '', userAgent = '') => {
    const userRes = await query('SELECT * FROM users WHERE email = $1', [email.toLowerCase().trim()]);
    if (userRes.rows.length === 0) {
        throw new Error('Invalid email or password');
    }

    const user = userRes.rows[0];

    if (user.status !== 'active') {
        throw new Error(`Account is ${user.status}. Please contact platform administrator.`);
    }

    const isValid = await comparePassword(password, user.password_hash);
    if (!isValid) {
        throw new Error('Invalid email or password');
    }

    // Check tenant status if not superadmin
    if (user.role !== 'superadmin' && user.tenant_id) {
        const tenantRes = await query('SELECT status FROM tenants WHERE id = $1', [user.tenant_id]);
        if (tenantRes.rows.length > 0 && tenantRes.rows[0].status !== 'active') {
            throw new Error(`Your business workspace is currently ${tenantRes.rows[0].status}.`);
        }
    }

    const tokens = generateTokens(user);

    // Save refresh token hash in user_sessions
    const refreshTokenHash = crypto.createHash('sha256').update(tokens.refreshToken).digest('hex');
    await query(`
        INSERT INTO user_sessions (user_id, refresh_token_hash, user_agent, ip_address, expires_at)
        VALUES ($1, $2, $3, $4, $5);
    `, [user.id, refreshTokenHash, userAgent, ipAddress, tokens.expiresAt]);

    // Update last login
    await query('UPDATE users SET last_login_at = NOW(), last_login_ip = $1 WHERE id = $2', [ipAddress, user.id]);

    return {
        user: {
            id: user.id,
            tenantId: user.tenant_id,
            name: user.name,
            email: user.email,
            phone: user.phone,
            role: user.role,
            avatarUrl: user.avatar_url
        },
        tokens
    };
};

/**
 * Refresh access token using valid refresh token
 * @param {string} refreshToken 
 * @returns {Promise<object>}
 */
const refreshAccessToken = async (refreshToken) => {
    let decoded;
    try {
        decoded = jwt.verify(refreshToken, JWT_REFRESH_SECRET);
    } catch (e) {
        throw new Error('Invalid or expired refresh token');
    }

    const refreshTokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    const sessionRes = await query(`
        SELECT s.*, u.tenant_id, u.role, u.email, u.name, u.status as user_status
        FROM user_sessions s
        JOIN users u ON u.id = s.user_id
        WHERE s.user_id = $1 AND s.refresh_token_hash = $2 AND s.is_revoked = FALSE AND s.expires_at > NOW();
    `, [decoded.userId, refreshTokenHash]);

    if (sessionRes.rows.length === 0) {
        throw new Error('Session expired or revoked');
    }

    const session = sessionRes.rows[0];
    if (session.user_status !== 'active') {
        throw new Error('User account is inactive');
    }

    const newTokens = generateTokens({
        id: session.user_id,
        tenant_id: session.tenant_id,
        role: session.role,
        email: session.email,
        name: session.name
    });

    return newTokens;
};

/**
 * Revoke session on logout
 * @param {string} refreshToken 
 */
const logout = async (refreshToken) => {
    if (!refreshToken) return;
    const refreshTokenHash = crypto.createHash('sha256').update(refreshToken).digest('hex');
    await query('UPDATE user_sessions SET is_revoked = TRUE WHERE refresh_token_hash = $1', [refreshTokenHash]);
};

/**
 * Auto-seed initial SuperAdmin if database has no users
 */
const autoSeedSuperAdmin = async () => {
    try {
        const countRes = await query('SELECT COUNT(*) as count FROM users');
        const count = parseInt(countRes.rows[0].count, 10);
        if (count === 0) {
            const defaultEmail = process.env.SUPERADMIN_EMAIL || 'admin@wa-auto.com';
            const defaultPassword = process.env.SUPERADMIN_INITIAL_PASSWORD || 'Admin@123456';
            const hash = await hashPassword(defaultPassword);

            await query(`
                INSERT INTO users (id, name, email, password_hash, role, status)
                VALUES (gen_random_uuid(), 'Platform SuperAdmin', $1, $2, 'superadmin', 'active');
            `, [defaultEmail.toLowerCase(), hash]);

            console.log(`[AUTH-SEED] ✅ Initial SuperAdmin created with email: ${defaultEmail}`);
            console.log(`[AUTH-SEED] ⚠️ Temporary Password: ${defaultPassword} (Please change upon first login!)`);
        }
    } catch (err) {
        console.error('[AUTH-SEED] ⚠️ Could not check/seed superadmin (PG might be offline):', err.message);
    }
};

module.exports = {
    hashPassword,
    comparePassword,
    generateTokens,
    login,
    refreshAccessToken,
    logout,
    autoSeedSuperAdmin,
    JWT_SECRET,
    JWT_REFRESH_SECRET
};

