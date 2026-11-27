/**
 * Jest setupFiles — runs in every test file BEFORE any application module is required.
 *
 * Points the app at the isolated test database. dotenv never overrides variables that are
 * already set, so values set here win over backend/.env. The hard check lives in
 * core/database/test-db-guard.js (enforced by db-pg.js); this file only chooses the target.
 */
'use strict';

const { getTestDatabaseName } = require('../../scripts/db/pg-env');

process.env.NODE_ENV = 'test';
process.env.DB_DRIVER = 'postgres';

if (process.env.TEST_DATABASE_URL) {
    process.env.DATABASE_URL = process.env.TEST_DATABASE_URL;
} else {
    process.env.PG_DATABASE = getTestDatabaseName();
    // Empty string (not delete): dotenv would otherwise fill DATABASE_URL back in from .env,
    // and db-pg.js treats '' as "not set" and falls back to the PG_* config above.
    process.env.DATABASE_URL = '';
}
