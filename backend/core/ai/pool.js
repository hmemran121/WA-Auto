'use strict';
/**
 * AI key pool (2026-12-03). Which keys to try for an AI task, in which order, and what to do after a call.
 *
 *   order     failover (default): primary first, then by priority; the first key is used until its quota
 *             ends, then the next one, and so on in a cycle.
 *             round_robin (app setting ai_rotation_mode): the least recently used key first, spreading load.
 *   quota     the key rests until its quota returns (the provider's "retry in ..." time, or the next Pacific
 *             midnight for a daily limit) and the next key is used; it rejoins the cycle by itself.
 *   auth      the key is disabled (status 'error'); workers/ai-config-recovery.js retries it every 30 min.
 *   model     the model is not available for this key (e.g. closed to new projects): disabled the same way,
 *             with a "change the model" message for the owner.
 *   transient a short rest (about a minute).
 *   unsupported  the key cannot read this input (e.g. audio on a text-only model): skipped, no penalty.
 * The GEMINI_API_KEY from .env is the last resort when it is not already in the pool.
 */
const repo = require('../repositories/ai-configs');
const { createModel, classifyError, cooldownUntil } = require('./providers');

const ENV_STATE = { until: 0, lastError: null };

const envEntry = () => (process.env.GEMINI_API_KEY ? {
    id: null, name: 'Environment Key (.env)', provider: 'google', api_key: process.env.GEMINI_API_KEY,
    model: process.env.GEMINI_MODEL || 'gemini-2.5-flash-lite', capabilities: ['text', 'image', 'audio'], is_env: true,
} : null);

const rotationMode = async (deps) => {
    try {
        const settings = deps.settings || require('../repositories/settings');
        return (await settings.getSetting('ai_rotation_mode')) === 'round_robin' ? 'round_robin' : 'failover';
    } catch (e) {
        return 'failover';
    }
};

/** The keys to try, in order. */
const candidates = async (deps = {}) => {
    const r = deps.repo || repo;
    let list = await r.getActiveAIConfigs();
    if ((await rotationMode(deps)) === 'round_robin') {
        list = [...list].sort((a, b) => (a.last_used_at ? new Date(a.last_used_at).getTime() : 0) - (b.last_used_at ? new Date(b.last_used_at).getTime() : 0));
    }
    const env = envEntry();
    if (env && !list.some((c) => c.api_key === env.api_key) && Date.now() >= ENV_STATE.until) list = [...list, env];
    return list;
};

const modelFor = (config, deps) => createModel(config, deps);

const onSuccess = async (config, deps = {}) => {
    if (config.is_env) { ENV_STATE.until = 0; ENV_STATE.lastError = null; return; }
    await (deps.repo || repo).markAIConfigOk(config.id);
};

/** Records a failure; resolves the error kind. */
const onFailure = async (config, err, deps = {}) => {
    const kind = classifyError(err);
    if (kind === 'unsupported') return kind;
    const message = String((err && err.message) || err);
    const until = cooldownUntil(err, kind);
    if (config.is_env) {
        ENV_STATE.until = until ? until.getTime() : Date.now() + 60 * 60 * 1000;
        ENV_STATE.lastError = message;
        return kind;
    }
    const r = deps.repo || repo;
    if (kind === 'model') {
        const why = `Model "${config.model}" is not available for this key: change the model. ${message}`.slice(0, 1000);
        await r.setAIConfigStatus(config.id, 'error', why);
        await r.markAIConfigFailed(config.id, null, why);
    } else if (kind === 'auth') {
        await r.setAIConfigStatus(config.id, 'error', `Auth failure: ${message}`.slice(0, 1000));
        await r.markAIConfigFailed(config.id, null, `Auth failure: ${message}`);
    } else {
        await r.markAIConfigFailed(config.id, until, message);
    }
    return kind;
};

/** The .env key's rest (for the owner's page). */
const envStatus = () => {
    const env = envEntry();
    if (!env) return null;
    return { name: env.name, model: env.model, resting_until: ENV_STATE.until > Date.now() ? new Date(ENV_STATE.until).toISOString() : null, last_error: ENV_STATE.lastError };
};

/** A real 16x16 solid red PNG (built once), for the image test. */
const TEST_PNG = (() => {
    const zlib = require('zlib');
    const chunk = (type, data) => {
        const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
        const td = Buffer.concat([Buffer.from(type), data]);
        const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(td) >>> 0);
        return Buffer.concat([len, td, crc]);
    };
    const size = 16;
    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
    ihdr[8] = 8; ihdr[9] = 2; // 8-bit RGB
    const row = Buffer.concat([Buffer.from([0]), Buffer.alloc(size * 3).fill(Buffer.from([220, 20, 30]))]);
    const raw = Buffer.concat(Array.from({ length: size }, () => row));
    return Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0)),
    ]).toString('base64');
})();

/** The owner's "Test" button: one tiny call through this key only. */
const testConfig = async (config, kind = 'text', deps = {}) => {
    const started = Date.now();
    const input = kind === 'image'
        ? [{ inlineData: { mimeType: 'image/png', data: TEST_PNG } }, { text: 'What colour is this image? Answer with one English word.' }]
        : 'Reply with exactly: OK';
    try {
        const model = module.exports.modelFor(config, deps); // through exports, so it can be replaced in tests
        const result = await model.generateContent(input);
        const reply = String(result.response.text() || '').trim().slice(0, 200);
        await onSuccess(config, deps);
        return { ok: true, ms: Date.now() - started, reply };
    } catch (err) {
        const errorKind = await onFailure(config, err, deps);
        return { ok: false, ms: Date.now() - started, kind: errorKind, error: String((err && err.message) || err).slice(0, 500) };
    }
};

/** Tests only. */
const resetEnvState = () => { ENV_STATE.until = 0; ENV_STATE.lastError = null; };

module.exports = { candidates, modelFor, onSuccess, onFailure, envStatus, testConfig, resetEnvState };
