/**
 * error-responses.js — no internal details in HTTP 500 responses (Phase A-9, I-15).
 *
 * ~160 route handlers end in `res.status(500).json({ error: e.message })`, which sends SQL errors,
 * file paths and stack-ish details to the browser. Instead of editing every handler, this
 * middleware wraps res.json: any 500 body is logged in full (with a request id) and replaced by a
 * generic message carrying that id, so staff can quote it and we can find the log line.
 *
 * Only status 500 is rewritten. 4xx messages are deliberate user-facing text, and 502/503 are used
 * for meaningful states such as "WhatsApp not connected".
 *
 * errorHandler() is the final Express error middleware for errors passed to next(err) / thrown in
 * synchronous handlers.
 */
'use strict';

const crypto = require('crypto');

const GENERIC_MESSAGE = 'Internal server error. Please try again or contact support with the request id.';

const newRequestId = () => crypto.randomBytes(6).toString('hex');

const sanitizeBody = (body, requestId) => {
    const out = { error: GENERIC_MESSAGE, requestId };
    if (body && typeof body === 'object' && 'success' in body) out.success = false;
    return out;
};

/** Must be mounted before the routes. */
const sanitizeServerErrors = (req, res, next) => {
    const requestId = req.get('x-request-id') && /^[A-Za-z0-9_-]{1,64}$/.test(req.get('x-request-id'))
        ? req.get('x-request-id')
        : newRequestId();
    req.id = requestId;
    res.setHeader('X-Request-Id', requestId);

    const originalJson = res.json.bind(res);
    res.json = (body) => {
        if (res.statusCode === 500) {
            const detail = body && typeof body === 'object' ? (body.error || body.message || body.details || JSON.stringify(body)) : body;
            console.error(`[HTTP 500] ${requestId} ${req.method} ${req.originalUrl}: ${detail}`);
            return originalJson(sanitizeBody(body, requestId));
        }
        return originalJson(body);
    };

    // Plain-text 500s (res.status(500).send(err.message))
    const originalSend = res.send.bind(res);
    res.send = (body) => {
        if (res.statusCode === 500 && typeof body === 'string' && !res.get('Content-Type')) {
            console.error(`[HTTP 500] ${requestId} ${req.method} ${req.originalUrl}: ${body}`);
            return originalJson(sanitizeBody(null, requestId));
        }
        return originalSend(body);
    };
    next();
};

/** Final error middleware (4 arguments, mount after all routes). */
// eslint-disable-next-line no-unused-vars
const errorHandler = (err, req, res, next) => {
    const status = Number(err && (err.status || err.statusCode)) || 500;
    if (res.headersSent) return next(err);
    if (status >= 400 && status < 500) {
        // body-parser errors etc. carry safe messages ("request entity too large", invalid JSON)
        return res.status(status).json({ success: false, error: err.expose === false ? 'Bad request' : (err.message || 'Bad request') });
    }
    console.error(`[HTTP ${status}] ${req.id || '-'} ${req.method} ${req.originalUrl}:`, err);
    return res.status(500).json({ success: false, error: GENERIC_MESSAGE, requestId: req.id });
};

module.exports = { sanitizeServerErrors, errorHandler, GENERIC_MESSAGE };
