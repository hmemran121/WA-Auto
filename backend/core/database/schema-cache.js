/**
 * schema-cache.js — "does this column exist yet?" for code that ships before its migration runs
 * (rollout order on the VPS, or a dev DB that has not been migrated). A missing column is re-checked
 * after a minute, so running the migration needs no restart.
 */
'use strict';

const { query } = require('./db-pg');

const RECHECK_MS = 60 * 1000;
const cache = new Map(); // "table.column" -> { ok, at }

const hasColumn = async (table, column) => {
    const key = `${table}.${column}`;
    const hit = cache.get(key);
    if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
    const res = await query(
        'SELECT 1 FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 AND column_name = $2',
        [table, column]
    );
    const ok = res.rowCount > 0;
    cache.set(key, { ok, at: Date.now() });
    return ok;
};

const hasTable = async (table) => {
    const key = `${table}.*`;
    const hit = cache.get(key);
    if (hit && (hit.ok || Date.now() - hit.at < RECHECK_MS)) return hit.ok;
    const res = await query('SELECT to_regclass($1) AS t', [table]);
    const ok = !!res.rows[0].t;
    cache.set(key, { ok, at: Date.now() });
    return ok;
};

/** Tests: forget everything (after the schema changed). */
const resetSchemaCache = () => cache.clear();

module.exports = { hasColumn, hasTable, resetSchemaCache };
