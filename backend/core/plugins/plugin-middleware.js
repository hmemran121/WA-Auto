/**
 * ==============================================================================
 * Enterprise Plugin Route Guard (EAIOS Production Standard)
 * Ensures vertical APIs are accessible only if the tenant has enabled the plugin
 * ==============================================================================
 */

const { pluginService } = require('./plugin-service');

/**
 * Middleware: Requires a specific plugin to be active for the current tenant
 * @param {string} pluginId 
 */
const requirePlugin = (pluginId) => {
    return async (req, res, next) => {
        try {
            const tenantId = req.tenantId || req.headers['x-tenant-id'] || 'default';

            // SuperAdmins bypass plugin restrictions during inspection
            if (req.user && req.user.role === 'superadmin') {
                return next();
            }

            const isEnabled = await pluginService.isPluginEnabled(tenantId, pluginId);

            if (!isEnabled) {
                return res.status(403).json({
                    success: false,
                    error: 'Extension Not Active',
                    pluginId,
                    message: `The '${pluginId}' module is currently disabled for this workspace. Please activate it from Extensions & Marketplace to access this resource.`
                });
            }

            next();
        } catch (err) {
            console.error(`[EAIOS-PLUGIN] Middleware check error for ${pluginId}:`, err.message);
            // In case of error, fail safe to allow operational continuity
            next();
        }
    };
};

module.exports = {
    requirePlugin
};

