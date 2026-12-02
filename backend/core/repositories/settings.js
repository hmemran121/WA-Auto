'use strict';
/**
 * App settings repository (Phase B-4.2 example; db.js re-exports it in B-4.3).
 * Same names and result shapes as db.js getSetting / setSetting / getAllSettings.
 */
const { one, many, query } = require('./base');

/** The value of a setting, or null. */
const getSetting = async (key, ctx) => {
    const row = await one('SELECT value FROM app_settings WHERE key = $1', [key], ctx);
    return row ? row.value : null;
};

/** Inserts or replaces a setting; the value is stored as text. */
const setSetting = async (key, value, ctx) => {
    await query(
        'INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value',
        [key, String(value)],
        ctx,
    );
    return { success: true };
};

/** Every setting as { key: value }. */
const getAllSettings = async (ctx) => {
    const settings = {};
    for (const r of await many('SELECT key, value FROM app_settings', [], ctx)) settings[r.key] = r.value;
    return settings;
};

module.exports = { getSetting, setSetting, getAllSettings };
