/**
 * access-gate.js — one middleware in front of every API route (Phase A-3).
 *
 * For every request under /api (and the legacy non-/api aliases):
 *   1. public rule (login/refresh/logout)      -> pass
 *   2. otherwise authenticate (bearer or cookie, CSRF header for cookie writes)
 *   3. no matching rule                        -> 403 (default deny; a test keeps this list complete)
 *   4. `self` rule                             -> pass (router does finer checks)
 *   5. user lacks every permission of the rule -> 403
 */
'use strict';

const { authenticateToken } = require('./auth-middleware');
const { findRule, isGated } = require('./route-permissions');
const { hasPermission } = require('./permissions');

const accessGate = (req, res, next) => {
    if (!isGated(req.path) || req.method === 'OPTIONS') return next();

    const rule = findRule(req.method, req.path);
    if (rule && rule.public) return next();

    return authenticateToken(req, res, () => {
        if (!rule) {
            console.warn(`[ACCESS] No permission rule for ${req.method} ${req.path} — denied (add it to route-permissions.js).`);
            return res.status(403).json({ success: false, error: 'You do not have access to this action.', code: 'NO_RULE' });
        }
        if (rule.self) return next();
        if (rule.any.some((p) => hasPermission(req.user.role, p))) return next();
        return res.status(403).json({
            success: false,
            error: 'You do not have access to this action.',
            code: 'FORBIDDEN',
            required: rule.any,
        });
    });
};

module.exports = { accessGate };
