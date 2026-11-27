/**
 * service-token.js — credential the WhatsApp worker uses to join the hub's Socket.io as the
 * trusted "service" (Phase A-4). Shared by server.js and whatsapp-service.js.
 *
 *   WA_SERVICE_TOKEN set (>= 32 chars)  -> used as is (recommended for production)
 *   otherwise                           -> HMAC-SHA256(JWT_SECRET, 'wa-service-socket-v1'), so both
 *                                          processes derive the same secret from the shared .env
 *                                          without a new variable.
 * Production refuses a missing/weak source; development warns. Never logged.
 */
'use strict';

const crypto = require('crypto');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env'), quiet: true });
const { isTestContext } = require('../database/test-db-guard');

const KNOWN_PUBLIC_SECRETS = new Set([
    'wa_auto_enterprise_jwt_secret_key_2026',
    'wa_auto_enterprise_refresh_jwt_secret_key_2026',
]);

let cached = null;

const getServiceToken = () => {
    if (cached) return cached;

    const explicit = process.env.WA_SERVICE_TOKEN || '';
    if (explicit.length >= 32) {
        cached = explicit;
        return cached;
    }
    if (isTestContext()) {
        cached = process.env.WA_SERVICE_TOKEN_TEST || crypto.randomBytes(32).toString('hex');
        return cached;
    }

    const base = process.env.JWT_SECRET || '';
    const weak = base.length < 32 || KNOWN_PUBLIC_SECRETS.has(base);
    if (weak) {
        const msg = '[SERVICE-AUTH] Neither WA_SERVICE_TOKEN (>= 32 chars) nor a strong JWT_SECRET is configured, so the WhatsApp worker credential is guessable.';
        if (process.env.NODE_ENV === 'production') throw new Error(`${msg} Refusing to start in production.`);
        console.warn(`\n⚠️  ${msg} (allowed only outside production)\n`);
    }
    cached = crypto.createHmac('sha256', base || 'wa-auto-dev-only').update('wa-service-socket-v1').digest('hex');
    return cached;
};

/** Constant-time comparison against the expected service token. */
const isValidServiceToken = (candidate) => {
    if (typeof candidate !== 'string' || candidate.length === 0) return false;
    const expected = Buffer.from(getServiceToken());
    const given = Buffer.from(candidate);
    return given.length === expected.length && crypto.timingSafeEqual(given, expected);
};

module.exports = { getServiceToken, isValidServiceToken };
