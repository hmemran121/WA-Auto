/**
 * Test DB helpers — the ONLY sanctioned way for tests to wipe or seed tables directly.
 *
 * Every call re-checks current_database() on the server side, so even a misconfigured
 * environment cannot truncate a real database (db-pg.js also refuses non-*_test targets).
 */
'use strict';

const { query } = require('../../core/database/db-pg');
const { TEST_DB_SUFFIX } = require('../../core/database/test-db-guard');

const assertOnTestDb = async () => {
    const res = await query('SELECT current_database() AS name');
    const name = res.rows[0].name;
    if (!name.endsWith(TEST_DB_SUFFIX)) {
        throw new Error(`[test-db helper] Connected to "${name}", refusing to modify a non-test database.`);
    }
};

/**
 * Empties the given tables (and anything that references them) and resets their id sequences.
 * @param {string[]} tables
 */
const truncateTables = async (tables) => {
    await assertOnTestDb();
    const list = tables.map((t) => `"${String(t).replace(/"/g, '""')}"`).join(', ');
    await query(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
};

/** Runs a parameterised query against the test DB (after the safety check). */
const testQuery = async (sql, params = []) => {
    await assertOnTestDb();
    return query(sql, params);
};

module.exports = { assertOnTestDb, truncateTables, testQuery };
