#!/usr/bin/env node
/**
 * start-backend-testdb.js — run the hub (API + Socket.io on port 3001) against the isolated
 * *_test database, for manual testing in the browser without touching wa_auto_prod.
 *
 *   npm run dev:testdb            (from backend/)
 *   node scripts/dev/start-backend-testdb.js
 *
 * - Database: PG_TEST_DATABASE (default wa_auto_test). PG_DATABASE / DATABASE_URL from backend/.env
 *   are overridden, and the script refuses to start unless the connected DB name ends in "_test".
 * - The WhatsApp worker (whatsapp-service.js) is a separate process and is NOT started here.
 * - Refresh the test DB with `npm run test:db:reset` (or any `npm test` run, which rebuilds it).
 *   Its accounts are the test fixtures in tests/setup/seed-test-db.js and tests/helpers/auth.js.
 */
'use strict';

const path = require('path');
const { Client } = require('pg');
const { getPgConfig, getTestDatabaseName } = require('../db/pg-env');
const { TEST_DB_SUFFIX } = require('../../core/database/test-db-guard');

const BACKEND_DIR = path.join(__dirname, '..', '..');
const testDb = getTestDatabaseName();

if (!testDb.endsWith(TEST_DB_SUFFIX)) {
    console.error(`[dev:testdb] Refusing: "${testDb}" is not a *${TEST_DB_SUFFIX} database.`);
    process.exit(1);
}

// Must be set before server.js (and db-pg.js) are loaded; dotenv never overrides existing vars.
process.env.PG_DATABASE = testDb;
delete process.env.DATABASE_URL;
process.env.NODE_ENV = 'development'; // 'test' would not listen; 'production' refuses dev secrets
process.chdir(BACKEND_DIR);

(async () => {
    const client = new Client(getPgConfig({ database: testDb }));
    await client.connect();
    const { rows } = await client.query('SELECT current_database() AS name');
    await client.end();
    if (!rows[0].name.endsWith(TEST_DB_SUFFIX)) {
        throw new Error(`Refusing: connected to "${rows[0].name}", not a *${TEST_DB_SUFFIX} database.`);
    }
    console.log(`[dev:testdb] Hub starting against "${rows[0].name}" (WhatsApp worker not started).`);
    require(path.join(BACKEND_DIR, 'server.js'));
})().catch((err) => {
    console.error('[dev:testdb] failed:', err.message);
    process.exit(1);
});
