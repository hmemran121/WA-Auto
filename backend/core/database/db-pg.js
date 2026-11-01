const { Pool } = require('pg');
const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '../../.env') });

// PostgreSQL Configuration
const pgConfig = {
    host: process.env.PG_HOST || 'localhost',
    port: parseInt(process.env.PG_PORT || '5432', 10),
    database: process.env.PG_DATABASE || 'wa_auto_prod',
    user: process.env.PG_USER || 'postgres',
    password: process.env.PG_PASSWORD || 'postgres',
    max: parseInt(process.env.PG_MAX_POOL || '20', 10), // Max concurrent connections in pool
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 5000,
};

// If DATABASE_URL is provided, prefer it (e.g., standard cloud URI)
const pool = process.env.DATABASE_URL
    ? new Pool({ connectionString: process.env.DATABASE_URL, max: pgConfig.max })
    : new Pool(pgConfig);

// Pool-level error catcher
pool.on('error', (err) => {
    console.error('[CRITICAL] 💥 Unexpected error on idle PostgreSQL client:', err);
});

/**
 * Execute a query with automatic connection checkout and timing
 * @param {string} text - SQL statement
 * @param {Array} params - Query parameters
 * @returns {Promise<any>}
 */
const query = async (text, params = []) => {
    const start = Date.now();
    try {
        const res = await pool.query(text, params);
        const duration = Date.now() - start;
        if (process.env.DEBUG_SQL === 'true') {
            console.log(`[PG-DEBUG] executed query: { duration: ${duration}ms, rows: ${res.rowCount} }`);
        }
        return res;
    } catch (err) {
        console.error(`[PG-ERROR] Query failed: "${text.substring(0, 100)}..."`, err.message);
        throw err;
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
