'use strict';
/**
 * Repository base (Phase B-4.2). Repositories replace the callback-style `db.run/get/all` calls of
 * db.js, which core/database/db-adapter.js rewrites from SQLite to PostgreSQL at run time. Here the SQL
 * is written for PostgreSQL directly:
 *   - async/await, `$1, $2` parameters
 *   - explicit `RETURNING` / `ON CONFLICT` (no implicit `RETURNING id`, no `INSERT OR IGNORE/REPLACE`)
 *   - PostgreSQL dates (`now()`, `interval`, `to_char`), never `strftime` / `datetime('now')`
 *
 * Every function takes an optional last argument `ctx`:
 *   - `ctx.client`   the transaction client given by withTransaction (otherwise the shared pool)
 *   - `ctx.tenantId` the tenant (Phase D: multi-tenant tables filter on it; ignored until then)
 */
const pg = require('../database/db-pg');

// SQLite-isms the adapter used to translate; a repository must not contain them.
const SQLITE_ISMS = /\bINSERT\s+OR\s+(IGNORE|REPLACE)\b|\bstrftime\s*\(|\bdatetime\s*\(|\blast_insert_rowid\s*\(/i;

const assertPgSql = (sql) => {
    if (SQLITE_ISMS.test(sql)) throw new Error(`[repository] SQLite syntax in a repository query: ${sql.slice(0, 80)}`);
};

/** Runs one statement; inside withTransaction it uses the transaction's client. Returns the pg result. */
const query = async (sql, params = [], ctx) => {
    assertPgSql(sql);
    if (ctx && ctx.client) return ctx.client.query(sql, params);
    return pg.query(sql, params);
};

/** All rows. */
const many = async (sql, params, ctx) => (await query(sql, params, ctx)).rows;

/** First row or null. */
const one = async (sql, params, ctx) => (await query(sql, params, ctx)).rows[0] || null;

/** Number of rows changed (the old `this.changes`). */
const changes = async (sql, params, ctx) => (await query(sql, params, ctx)).rowCount;

/**
 * Runs fn(txCtx) in one transaction; txCtx = { ...ctx, client }. A nested call joins the outer
 * transaction instead of opening a second connection, so repositories can call each other freely.
 */
const withTransaction = async (fn, ctx = {}) => {
    if (ctx.client) return fn(ctx);
    return pg.withTransaction((client) => fn({ ...ctx, client }));
};

/** The tenant of a call, or null (single-tenant today). */
const tenantOf = (ctx) => (ctx && ctx.tenantId) || null;

module.exports = { query, many, one, changes, withTransaction, tenantOf, assertPgSql, SQLITE_ISMS };
