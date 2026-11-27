#!/usr/bin/env node
/**
 * reset-test-db.js — (re)creates the isolated test database and applies all migrations.
 *
 * Safety:
 *   - Only ever operates on a database whose name ends in "_test" (hard check, no override).
 *   - Connects to the "postgres" maintenance DB only to CREATE the test DB if missing.
 *   - Wipes the test DB's public schema, then runs every migration from scratch.
 *
 * Used by Jest globalSetup (tests/setup/global-setup.js) and runnable by hand:
 *   npm run test:db:reset
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { Client } = require('pg');
const { BACKEND_DIR, getPgConfig, toConnectionString, getTestDatabaseName, MIGRATION_IGNORE_PATTERN } = require('./pg-env');
const { TEST_DB_SUFFIX } = require('../../core/database/test-db-guard');

const quoteIdent = (name) => `"${String(name).replace(/"/g, '""')}"`;

const resetTestDb = async ({ log = console.log } = {}) => {
    let cfg;
    let dbName;
    if (process.env.TEST_DATABASE_URL) {
        cfg = { connectionString: process.env.TEST_DATABASE_URL };
        dbName = decodeURIComponent(new URL(process.env.TEST_DATABASE_URL).pathname.slice(1));
    } else {
        dbName = getTestDatabaseName();
        cfg = getPgConfig({ database: dbName });
    }

    if (!dbName.endsWith(TEST_DB_SUFFIX)) {
        throw new Error(`[reset-test-db] Refusing to reset "${dbName}": name must end in "${TEST_DB_SUFFIX}".`);
    }

    // 1. Create the database if it does not exist (only possible with PG_* style config)
    if (!cfg.connectionString) {
        const admin = new Client({ ...cfg, database: 'postgres' });
        await admin.connect();
        try {
            const exists = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [dbName]);
            if (exists.rowCount === 0) {
                await admin.query(`CREATE DATABASE ${quoteIdent(dbName)}`);
                log(`[reset-test-db] Created database ${dbName}`);
            }
        } finally {
            await admin.end();
        }
    }

    // 2. Wipe the schema (drops tables, sequences, functions, extensions in public)
    const client = new Client(cfg);
    await client.connect();
    try {
        const current = await client.query('SELECT current_database() AS name');
        if (!current.rows[0].name.endsWith(TEST_DB_SUFFIX)) {
            throw new Error(`[reset-test-db] Connected to "${current.rows[0].name}", expected a *${TEST_DB_SUFFIX} database. Aborting.`);
        }
        await client.query('DROP SCHEMA IF EXISTS public CASCADE');
        await client.query('CREATE SCHEMA public');
    } finally {
        await client.end();
    }

    // 3. Apply every migration from scratch
    const bin = require.resolve('node-pg-migrate/bin/node-pg-migrate'); // exports map adds ".js"
    const result = spawnSync(
        process.execPath,
        [bin, 'up', '--migrations-dir', path.join(BACKEND_DIR, 'migrations'), '--ignore-pattern', MIGRATION_IGNORE_PATTERN, '--migration-file-language', 'sql', '--check-order'],
        {
            cwd: BACKEND_DIR,
            encoding: 'utf8',
            env: { ...process.env, DATABASE_URL: toConnectionString(cfg) },
        }
    );
    if (result.status !== 0) {
        const redact = (s) => String(s || '').replace(/postgres(ql)?:\/\/[^@\s]*@/g, 'postgres://***@');
        throw new Error(`[reset-test-db] Migrations failed:\n${redact(result.stdout)}\n${redact(result.stderr)}`);
    }

    // 4. Test-only fixtures (tenant, superadmin, one catalog product)
    const { seedTestDb } = require('../../tests/setup/seed-test-db');
    await seedTestDb(cfg);
    log(`[reset-test-db] ${dbName} reset, migrated and seeded.`);
    return dbName;
};

module.exports = { resetTestDb };

if (require.main === module) {
    resetTestDb().catch((err) => {
        console.error(err.message);
        process.exit(1);
    });
}
