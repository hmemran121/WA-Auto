/**
 * ==============================================================================
 * Enterprise Plugin API Router (EAIOS Production Standard)
 * Endpoints for Plugin Discovery, Activation Toggle, and Dynamic Client Navigation
 * ==============================================================================
 */

const express = require('express');
const router = express.Router();
const { pluginService } = require('./plugin-service');

/**
 * GET /api/v1/plugins
 * Lists all plugins in marketplace with activation status for current tenant
 */
router.get('/', async (req, res) => {
    try {
        // Authenticated tenant only (the access gate runs first); x-tenant-id is honoured for SuperAdmins by auth
        const tenantId = await pluginService.resolveTenantKey(req.tenantId);
        const plugins = await pluginService.listPlugins(tenantId);

        res.json({
            success: true,
            tenantId,
            count: plugins.length,
            plugins
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/v1/plugins/active
 * Returns only enabled plugins for current tenant (Used by Frontend Sidebar Bootstrapper)
 */
router.get('/active', async (req, res) => {
    try {
        // Authenticated tenant only (the access gate runs first); x-tenant-id is honoured for SuperAdmins by auth
        const tenantId = await pluginService.resolveTenantKey(req.tenantId);
        const activePlugins = await pluginService.getActivePlugins(tenantId);

        res.json({
            success: true,
            tenantId,
            count: activePlugins.length,
            activePlugins
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/plugins/:id/toggle
 * Toggles a plugin ON or OFF for current tenant
 * Body: { isEnabled: boolean }
 */
router.post('/:id/toggle', async (req, res) => {
    try {
        // Only users with plugins.manage reach this (access gate). A SuperAdmin targeting a tenant
        // explicitly (x-tenant-id) creates that tenant's own rows; otherwise the inherited key is used.
        const explicitTenant = req.user && req.user.role === 'superadmin' && req.headers['x-tenant-id'];
        const tenantId = explicitTenant ? req.tenantId : await pluginService.resolveTenantKey(req.tenantId);
        const pluginId = req.params.id;
        const { isEnabled } = req.body;

        if (typeof isEnabled !== 'boolean') {
            return res.status(400).json({
                success: false,
                error: 'Field isEnabled (boolean) is required in request body.'
            });
        }

        const result = await pluginService.togglePlugin(tenantId, pluginId, isEnabled);

        res.json(result);
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;

