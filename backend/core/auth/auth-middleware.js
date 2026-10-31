const jwt = require('jsonwebtoken');
const { JWT_SECRET } = require('./auth-service');

/**
 * Express Middleware: Validate JWT Access Token
 */
const authenticateToken = (req, res, next) => {
    const authHeader = req.headers['authorization'];
    const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.split(' ')[1] : null;

    if (!token) {
        return res.status(401).json({ success: false, error: 'Authentication required. No token provided.' });
    }

    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return res.status(403).json({ success: false, error: 'Token is invalid or expired.' });
        }
        req.user = decoded; // { userId, tenantId, role, email, name }
        req.tenantId = decoded.tenantId;

        // If SuperAdmin wants to operate in context of a specific tenant via header
        if (decoded.role === 'superadmin' && req.headers['x-tenant-id']) {
            req.tenantId = req.headers['x-tenant-id'];
        }

        next();
    });
};

/**
 * Role-Based Access Control (RBAC) Middleware
 * @param {Array<string>|string} allowedRoles 
 */
const requireRole = (allowedRoles) => {
    const roles = Array.isArray(allowedRoles) ? allowedRoles : [allowedRoles];

    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ success: false, error: 'Authentication required' });
        }

        // SuperAdmin has bypass access across all routes
        if (req.user.role === 'superadmin') {
            return next();
        }

        if (!roles.includes(req.user.role)) {
            return res.status(403).json({
                success: false,
                error: `Access denied. Requires one of roles: [${roles.join(', ')}]. Your role: ${req.user.role}`
            });
        }

        next();
    };
};

/**
 * Socket.io Handshake Authentication Middleware
 */
const socketAuthMiddleware = (socket, next) => {
    const token = socket.handshake.auth?.token || socket.handshake.headers?.authorization?.replace('Bearer ', '');

    if (!token) {
        return next(new Error('Authentication error: Token required for WebSocket connection'));
    }

    jwt.verify(token, JWT_SECRET, (err, decoded) => {
        if (err) {
            return next(new Error('Authentication error: Invalid or expired token'));
        }
        socket.user = decoded;
        socket.join(`tenant:${decoded.tenantId}`);
        if (decoded.role === 'superadmin') {
            socket.join('role:superadmin');
        }
        next();
    });
};

module.exports = {
    authenticateToken,
    requireRole,
    socketAuthMiddleware
};

