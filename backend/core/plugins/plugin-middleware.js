/**
 * ==============================================================================
 * Enterprise Plugin Route Guard (EAIOS Production Standard)
 * Ensures vertical APIs are accessible only if the tenant has enabled the plugin
 * ==============================================================================
 *
 * Runs after the global access gate (core/auth/access-gate.js), so req.user / req.tenantId are
 * the AUTHENTICATED values. A client-supplied x-tenant-id is only honoured for SuperAdmins (by the
 * auth middleware). On errors it now fails CLOSED (it used to call next() on any error).
 */

const { pluginService } = require('./plugin-service');

/**
 * Middleware: Requires a specific plugin to be active for the current tenant
 * @param {string} pluginId
 */
const requirePlugin = (pluginId) => {
    return async (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }
        try {
            // SuperAdmins bypass plugin restrictions during inspection
            if (req.user.role === 'superadmin') return next();

            const tenantKey = await pluginService.resolveTenantKey(req.tenantId);
            const isEnabled = await pluginService.isPluginEnabled(tenantKey, pluginId);
            if (!isEnabled) {
                return res.status(403).json({
                    success: false,
                    error: 'Extension Not Active',
                    pluginId,
                    message: `The '${pluginId}' module is currently disabled for this workspace. Please activate it from Extensions & Marketplace to access this resource.`,
                });
            }
            return next();
        } catch (err) {
            console.error(`[EAIOS-PLUGIN] Middleware check error for ${pluginId}:`, err.message);
            return res.status(503).json({ success: false, error: 'Extension check unavailable. Please retry.' });
        }
    };
};

module.exports = {
    requirePlugin
};
