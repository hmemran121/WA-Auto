const { Pool, types } = require('pg');

// NUMERIC (OID 1700) -> JS number. node-pg returns NUMERIC as a string by default, but the OMS /
// finance code was written for SQLite (REAL -> number) and does arithmetic like `paid + x`, which
// silently concatenates strings. All money/qty values here are far below 2^53, so this is exact
// enough for 2-3 decimal places. (BIGINT/COUNT(*) stay strings on purpose.)
types.setTypeParser(1700, (value) => (value === null ? null : parseFloat(value)));
const path = require('path');
const { assertSafeTestDatabase } = require('./test-db-guard');
require('dotenv').config({ path: path.join(__dirname, '../../.env'), quiet: true });

// PostgreSQL Configuration
const pgConfig = {
    host: process.env.PG_HOST || 'localhost',
    port: parseInt(process.env.PG_PORT || '5432', 10),
    database: process.env.PG_DATABASE || 'wa_auto_prod',
    user: process.env.PG_USER || 'postgres',
    password: process.env.PG_PASSWORD || 'postgres',
    max: parseInt(process.env.PG_MAX_POOL || '20', 10), // Max concurrent connections in pool
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000, // Resilient timeout for cold start / wake-up
};

// Hard stop: in a test context only *_test databases are allowed (see test-db-guard.js)
assertSafeTestDatabase(
    process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : pgConfig
);

// If DATABASE_URL is provided, prefer it (e.g., standard cloud URI)
const pool = process.env.DATABASE_URL
    ? new Pool({ connectionString: process.env.DATABASE_URL, max: pgConfig.max })
    : new Pool(pgConfig);

// Pool-level error catcher
pool.on('error', (err) => {
    console.error('[CRITICAL] 💥 Unexpected error on idle PostgreSQL client:', err.message || err);
});

/**
 * Execute a query with automatic connection checkout, timing, and transient retry
 * @param {string} text - SQL statement
 * @param {Array} params - Query parameters
 * @param {number} retries - Number of retry attempts on transient disconnects
 * @returns {Promise<any>}
 */
const query = async (text, params = [], retries = 2) => {
    const start = Date.now();
    for (let attempt = 0; attempt <= retries; attempt++) {
        try {
            const res = await pool.query(text, params);
            const duration = Date.now() - start;
            if (process.env.DEBUG_SQL === 'true') {
                console.log(`[PG-DEBUG] executed query: { duration: ${duration}ms, rows: ${res.rowCount} }`);
            }
            return res;
        } catch (err) {
            const isTransient = /connection terminated|timeout|ECONNREFUSED|ECONNRESET/i.test(err.message || '');
            if (isTransient && attempt < retries) {
                const backoff = (attempt + 1) * 1000;
                console.warn(`[PG-RETRY] Transient connection error ("${err.message}"). Retrying query in ${backoff}ms (Attempt ${attempt + 1}/${retries})...`);
                await new Promise(r => setTimeout(r, backoff));
                continue;
            }
            console.error(`[PG-ERROR] Query failed: "${text.substring(0, 100)}..."`, err.message);
            throw err;
        }
    }
};

/**
 * Run operations within a single isolated ACID transaction
 * @param {Function} callback - Async function receiving the transactional client
 * @returns {Promise<any>}
 */
const withTransaction = async (callback) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const result = await callback(client);
        await client.query('COMMIT');
        return result;
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('[PG-TRANSACTION-ROLLBACK] Error in transaction:', err.message);
        throw err;
    } finally {
        client.release();
    }
};

/**
 * Health check to verify PostgreSQL connectivity
 * @returns {Promise<boolean>}
 */
const checkConnection = async () => {
    try {
        const res = await pool.query('SELECT NOW() as current_time, version() as pg_version;');
        console.log(`[PG-HEALTH] Connected to PostgreSQL successfully at ${res.rows[0].current_time}`);
        return true;
    } catch (err) {
        console.error('[PG-HEALTH] ❌ Failed to connect to PostgreSQL:', err.message);
        return false;
    }
};

module.exports = {
    pool,
    query,
    withTransaction,
    checkConnection,
};
