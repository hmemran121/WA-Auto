const express = require('express');
const router = express.Router();
const { authenticateToken, requireRole } = require('../auth/auth-middleware');
const { query } = require('../database/db-pg');
const { invalidateAuthState } = require('../auth/auth-service');
const os = require('os');

// Protect all admin routes: Requires SuperAdmin
router.use(authenticateToken);
router.use(requireRole('superadmin'));

/**
 * GET /api/v1/admin/tenants
 * List all business workspaces with usage metrics
 */
router.get('/tenants', async (req, res) => {
    try {
        const tenantsRes = await query(`
            SELECT t.*,
                   (SELECT COUNT(*) FROM customers c WHERE c.tenant_id = t.id) as customer_count,
                   (SELECT COUNT(*) FROM campaigns camp WHERE camp.tenant_id = t.id) as campaign_count,
                   (SELECT COUNT(*) FROM orders o WHERE o.tenant_id = t.id) as order_count,
                   (SELECT COUNT(*) FROM users u WHERE u.tenant_id = t.id) as staff_count
            FROM tenants t
            ORDER BY t.created_at DESC;
        `);

        res.json({
            success: true,
            data: { tenants: tenantsRes.rows }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * PATCH /api/v1/admin/tenants/:id/status
 * SuperAdmin Kill Switch: Activate or Suspend a business tenant
 */
router.patch('/tenants/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body; // 'active', 'suspended', 'expired'

        if (!['active', 'suspended', 'expired'].includes(status)) {
            return res.status(400).json({ success: false, error: 'Invalid status. Must be active, suspended, or expired.' });
        }

        const result = await query(`
            UPDATE tenants SET status = $1, updated_at = NOW()
            WHERE id = $2
            RETURNING *;
        `, [status, id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Tenant not found' });
        }

        // Suspension takes effect on the very next request (not after the auth cache expires)
        invalidateAuthState();

        res.json({
            success: true,
            message: `Tenant status updated to ${status}`,
            data: { tenant: result.rows[0] }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * PATCH /api/v1/admin/tenants/:id/quota
 * Update monthly message limit and plan tier
 */
router.patch('/tenants/:id/quota', async (req, res) => {
    try {
        const { id } = req.params;
        const { monthly_msg_limit, plan_tier } = req.body;

        const result = await query(`
            UPDATE tenants
            SET monthly_msg_limit = COALESCE($1, monthly_msg_limit),
                plan_tier = COALESCE($2, plan_tier),
                updated_at = NOW()
            WHERE id = $3
            RETURNING *;
        `, [monthly_msg_limit, plan_tier, id]);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'Tenant not found' });
        }

        res.json({
            success: true,
            message: 'Tenant quota & plan updated successfully',
            data: { tenant: result.rows[0] }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/v1/admin/announcements
 * List all platform-wide announcements
 */
router.get('/announcements', async (req, res) => {
    try {
        const result = await query(`
            SELECT a.*, u.name as created_by_name
            FROM system_announcements a
            LEFT JOIN users u ON u.id = a.created_by
            ORDER BY a.created_at DESC;
        `);

        res.json({ success: true, data: { announcements: result.rows } });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/admin/announcements
 * Create a new global or tenant-specific announcement banner
 */
router.post('/announcements', async (req, res) => {
    try {
        const { title, message, type = 'info', target_role = 'all', target_tenant_id = null, expires_at = null } = req.body;

        if (!title || !message) {
            return res.status(400).json({ success: false, error: 'Title and message are required' });
        }

        const result = await query(`
            INSERT INTO system_announcements (title, message, type, target_role, target_tenant_id, expires_at, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
            RETURNING *;
        `, [title, message, type, target_role, target_tenant_id, expires_at, req.user.userId]);

        // Broadcast to all connected Socket.io clients if global.io is available
        if (global.io) {
            global.io.emit('system_announcement', result.rows[0]);
        }

        res.json({
            success: true,
            message: 'System announcement published successfully',
            data: { announcement: result.rows[0] }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * DELETE /api/v1/admin/announcements/:id
 * Remove an announcement
 */
router.delete('/announcements/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await query('DELETE FROM system_announcements WHERE id = $1', [id]);
        res.json({ success: true, message: 'Announcement deleted' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/v1/admin/telemetry
 * Real-time server diagnostics & system health
 */
router.get('/telemetry', async (req, res) => {
    try {
        const totalMem = os.totalmem();
        const freeMem = os.freemem();
        const usedMem = totalMem - freeMem;
        const memoryUsageMB = {
            total: Math.round(totalMem / (1024 * 1024)),
            used: Math.round(usedMem / (1024 * 1024)),
            free: Math.round(freeMem / (1024 * 1024)),
            percentage: Math.round((usedMem / totalMem) * 100)
        };

        const activeSessionsRes = await query(`SELECT COUNT(*) as count FROM whatsapp_accounts WHERE status = 'connected'`);
        const totalUsersRes = await query(`SELECT COUNT(*) as count FROM users`);
        const totalTenantsRes = await query(`SELECT COUNT(*) as count FROM tenants`);

        res.json({
            success: true,
            data: {
                telemetry: {
                    uptimeSeconds: Math.round(process.uptime()),
                    nodeVersion: process.version,
                    platform: process.platform,
                    cpuCount: os.cpus().length,
                    memory: memoryUsageMB,
                    connectedWhatsAppSessions: parseInt(activeSessionsRes.rows[0].count, 10),
                    totalTenants: parseInt(totalTenantsRes.rows[0].count, 10),
                    totalUsers: parseInt(totalUsersRes.rows[0].count, 10),
                    timestamp: new Date().toISOString()
                }
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;

