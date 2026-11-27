/**
 * rate-limit.js — small fixed-window limiter for the login endpoint (single-process deployment).
 * Keyed by IP and by IP+email, so one attacker cannot lock out a user from a different IP.
 */
'use strict';

const createLimiter = ({ windowMs, max }) => {
    const hits = new Map(); // key -> { count, resetAt }

    const sweep = setInterval(() => {
        const now = Date.now();
        for (const [key, v] of hits) if (v.resetAt <= now) hits.delete(key);
    }, windowMs);
    if (typeof sweep.unref === 'function') sweep.unref();

    return {
        /** @returns {{ allowed: boolean, retryAfterSeconds: number }} */
        hit(key) {
            const now = Date.now();
            let entry = hits.get(key);
            if (!entry || entry.resetAt <= now) {
                entry = { count: 0, resetAt: now + windowMs };
                hits.set(key, entry);
            }
            entry.count += 1;
            return { allowed: entry.count <= max, retryAfterSeconds: Math.ceil((entry.resetAt - now) / 1000) };
        },
        reset(key) {
            hits.delete(key);
        },
    };
};

module.exports = { createLimiter };
