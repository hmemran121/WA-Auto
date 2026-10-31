const express = require('express');
const router = express.Router();
const authService = require('./auth-service');
const { authenticateToken, requireRole } = require('./auth-middleware');
const { query } = require('../database/db-pg');

/**
 * POST /api/v1/auth/login
 * User & SuperAdmin Login
 */
router.post('/login', async (req, res) => {
    try {
        const { email, password } = req.body;
        if (!email || !password) {
            return res.status(400).json({ success: false, error: 'Email and password are required' });
        }

        const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || '';
        const userAgent = req.headers['user-agent'] || '';

        const result = await authService.login(email, password, ip, userAgent);

        res.json({
            success: true,
            message: 'Login successful',
            data: result
        });
    } catch (err) {
        res.status(401).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/auth/refresh
 * Refresh expired access token
 */
router.post('/refresh', async (req, res) => {
    try {
        const { refreshToken } = req.body;
        if (!refreshToken) {
            return res.status(400).json({ success: false, error: 'Refresh token is required' });
        }

        const tokens = await authService.refreshAccessToken(refreshToken);
        res.json({
            success: true,
            data: { tokens }
        });
    } catch (err) {
        res.status(401).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/auth/logout
 * Revoke session
 */
router.post('/logout', async (req, res) => {
    try {
        const { refreshToken } = req.body;
        if (refreshToken) {
            await authService.logout(refreshToken);
        }
        res.json({ success: true, message: 'Logged out successfully' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/v1/auth/me
 * Get current authenticated user profile
 */
router.get('/me', authenticateToken, async (req, res) => {
    try {
        const userRes = await query(`
            SELECT u.id, u.tenant_id, u.name, u.email, u.phone, u.role, u.status, u.avatar_url,
                   t.business_name, t.plan_tier, t.monthly_msg_limit, t.current_month_usage
            FROM users u
            LEFT JOIN tenants t ON t.id = u.tenant_id
            WHERE u.id = $1
        `, [req.user.userId]);

        if (userRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'User not found' });
        }

        res.json({
            success: true,
            data: { user: userRes.rows[0] }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/auth/register-staff
 * Create staff / operator under the current tenant (Managers or SuperAdmins only)
 */
router.post('/register-staff', authenticateToken, requireRole(['superadmin', 'manager']), async (req, res) => {
    try {
        const { name, email, phone, password, role = 'operator' } = req.body;

        if (!name || !email || !password) {
            return res.status(400).json({ success: false, error: 'Name, email, and password are required' });
        }

        const targetTenantId = req.user.role === 'superadmin' && req.body.tenantId
            ? req.body.tenantId
            : req.user.tenantId;

        const hash = await authService.hashPassword(password);

        const newStaff = await query(`
            INSERT INTO users (id, tenant_id, name, email, phone, password_hash, role, status)
            VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, 'active')
            RETURNING id, name, email, phone, role, status, created_at;
        `, [targetTenantId, name, email.toLowerCase().trim(), phone || null, hash, role]);

        res.json({
            success: true,
            message: 'Staff user created successfully',
            data: { staff: newStaff.rows[0] }
        });
    } catch (err) {
        if (err.message.includes('unique constraint') || err.message.includes('users_email_key')) {
            return res.status(409).json({ success: false, error: 'Email already registered' });
        }
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;

