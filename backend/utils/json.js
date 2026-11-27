/**
 * json.js — read JSON columns safely under both drivers.
 *
 * SQLite stored JSON as TEXT (so the code calls JSON.parse everywhere), but node-pg already
 * returns JSONB/JSON columns as objects/arrays. JSON.parse(object) throws, and most call sites
 * swallow that error and fall back to [] — silently dropping order items, variants, tags, etc.
 *
 * parseJson(value, fallback):
 *   - null / undefined / ''  -> fallback
 *   - object / array         -> returned as-is (already parsed by the driver)
 *   - string                 -> JSON.parse(string)  (still throws on invalid JSON, like before)
 */
'use strict';

const parseJson = (value, fallback = null) => {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    return JSON.parse(value);
};

module.exports = { parseJson };
