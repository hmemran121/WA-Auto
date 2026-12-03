'use strict';
/**
 * AI API keys (ai_api_configs) for the key pool (core/ai/pool.js). The first seven functions keep the
 * names and result shapes of the db.js versions they replace (db.js re-exports them); the rest are the
 * rotation state used by the pool and the owner's page.
 */
const { one, many, changes, query, withTransaction } = require('./base');

const ORDER = 'ORDER BY is_primary DESC, priority ASC, id ASC';
const EDITABLE = ['name', 'provider', 'api_key', 'model', 'status', 'is_primary', 'usage_count', 'base_url', 'capabilities', 'priority'];

const getAIConfigs = async (ctx) => many(`SELECT * FROM ai_api_configs ${ORDER}`, [], ctx);

/** Active keys that are not resting (cooldown over). */
const getActiveAIConfigs = async (ctx) => many(
    `SELECT * FROM ai_api_configs WHERE status = 'active' AND (cooldown_until IS NULL OR cooldown_until <= now()) ${ORDER}`,
    [],
    ctx,
);

const getAIConfigById = async (id, ctx) => one('SELECT * FROM ai_api_configs WHERE id = $1', [id], ctx);

/** Resolves { id }. A primary key makes every other key non-primary. */
const addAIConfig = async (data, ctx) => withTransaction(async (tx) => {
    const { name, provider, api_key, model, is_primary, base_url = null, capabilities = null, priority = 100 } = data;
    const row = await one(
        `INSERT INTO ai_api_configs (name, provider, api_key, model, is_primary, base_url, capabilities, priority)
         VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::text[], '{text}'), $8) RETURNING id`,
        [name, provider || 'google', api_key, model || 'gemini-2.5-flash-lite', is_primary ? 1 : 0, base_url, capabilities, priority],
        tx,
    );
    if (is_primary) await query('UPDATE ai_api_configs SET is_primary = 0 WHERE id != $1', [row.id], tx);
    return { id: row.id };
}, ctx);

/** Only the editable fields; an empty or masked api_key ("abcd••••wxyz") keeps the stored key. */
const updateAIConfig = async (id, data, ctx) => withTransaction(async (tx) => {
    const set = [];
    const params = [];
    for (const [key, val] of Object.entries(data || {})) {
        if (!EDITABLE.includes(key)) continue;
        if (key === 'api_key' && (!val || String(val).includes('•'))) continue;
        params.push(key === 'is_primary' ? (val ? 1 : 0) : val);
        set.push(`${key} = $${params.length}${key === 'capabilities' ? '::text[]' : ''}`);
    }
    params.push(id);
    await query(`UPDATE ai_api_configs SET ${[...set, 'updated_at = CURRENT_TIMESTAMP'].join(', ')} WHERE id = $${params.length}`, params, tx);
    if (data && data.is_primary) await query('UPDATE ai_api_configs SET is_primary = 0 WHERE id != $1', [id], tx);
    return { success: true };
}, ctx);

const deleteAIConfig = async (id, ctx) => {
    await query('DELETE FROM ai_api_configs WHERE id = $1', [id], ctx);
    return { success: true };
};

const setAIConfigStatus = async (id, status, error = null, ctx) => {
    await query('UPDATE ai_api_configs SET status = $1, last_error = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3', [status, error, id], ctx);
    return { success: true };
};

/** Every 30 minutes (workers/ai-config-recovery.js): keys marked limit_exceeded / error get another chance. */
const resetStaleAIConfigs = async (ctx) => ({
    changes: await changes("UPDATE ai_api_configs SET status = 'active' WHERE status IN ('limit_exceeded', 'error')", [], ctx),
});

// ── Rotation state ──────────────────────────────────────────────────────────────────────────

/** A call through the key worked: count it, clear any rest and error. */
const markAIConfigOk = async (id, ctx) => {
    await query(
        `UPDATE ai_api_configs SET success_count = success_count + 1, last_used_at = now(), last_ok_at = now(),
             cooldown_until = NULL, last_error = NULL WHERE id = $1`,
        [id],
        ctx,
    );
};

/** A call failed: count it and rest the key until `until` (null = no rest). */
const markAIConfigFailed = async (id, until, error, ctx) => {
    await query(
        `UPDATE ai_api_configs SET failure_count = failure_count + 1, last_used_at = now(),
             cooldown_until = $2, last_error = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
        [id, until, error ? String(error).slice(0, 1000) : null],
        ctx,
    );
};

/** The owner's "reset": active again now, no rest, no error. */
const resetAIConfig = async (id, ctx) => ({
    changes: await changes(
        "UPDATE ai_api_configs SET status = 'active', cooldown_until = NULL, last_error = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [id],
        ctx,
    ),
});

/** The owner's order: ids first to last get priority 10, 20, 30, ... */
const reorderAIConfigs = async (ids, ctx) => withTransaction(async (tx) => {
    for (const [i, id] of (ids || []).entries()) {
        await query('UPDATE ai_api_configs SET priority = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [(i + 1) * 10, id], tx);
    }
    return { success: true };
}, ctx);

module.exports = {
    getAIConfigs, getActiveAIConfigs, getAIConfigById, addAIConfig, updateAIConfig, deleteAIConfig, setAIConfigStatus,
    resetStaleAIConfigs, markAIConfigOk, markAIConfigFailed, resetAIConfig, reorderAIConfigs,
};
