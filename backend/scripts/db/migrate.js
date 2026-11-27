#!/usr/bin/env node
/**
 * migrate.js — thin wrapper around the node-pg-migrate CLI.
 *
 *   npm run db:migrate -- up            apply pending migrations to the DB in .env (PG_*)
 *   npm run db:migrate -- up 1 --fake   mark the baseline as applied on an existing DB
 *   npm run db:migrate -- create add_customer_ledger
 *
 * Builds DATABASE_URL from PG_* variables (or uses DATABASE_URL) and passes it to the child
 * process through its environment only, so credentials never appear in argv or logs.
 * `down` is blocked unless ALLOW_MIGRATE_DOWN=1, because most migrations touching live
 * financial data cannot be safely reversed by a script.
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const { BACKEND_DIR, getPgConfig, toConnectionString, MIGRATION_IGNORE_PATTERN } = require('./pg-env');

const args = process.argv.slice(2);
const action = args[0];

if (!action) {
    console.error('Usage: npm run db:migrate -- <up|down|create|redo> [options]');
    process.exit(1);
}
if ((action === 'down' || action === 'redo') && process.env.ALLOW_MIGRATE_DOWN !== '1') {
    console.error(`[db:migrate] "${action}" is blocked. Restore from backup instead, or set ALLOW_MIGRATE_DOWN=1 if you really mean it.`);
    process.exit(1);
}

const cfg = process.env.DATABASE_URL ? { connectionString: process.env.DATABASE_URL } : getPgConfig();
if (action !== 'create' && !cfg.connectionString && !cfg.database) {
    console.error('[db:migrate] No database configured (set PG_DATABASE or DATABASE_URL).');
    process.exit(1);
}

const bin = require.resolve('node-pg-migrate/bin/node-pg-migrate'); // exports map adds ".js"
const cliArgs = [
    bin,
    ...args,
    '--migrations-dir', path.join(BACKEND_DIR, 'migrations'),
    '--ignore-pattern', MIGRATION_IGNORE_PATTERN,
    '--migration-file-language', 'sql',
    '--check-order',
];

const result = spawnSync(process.execPath, cliArgs, {
    cwd: BACKEND_DIR,
    stdio: 'inherit',
    env: { ...process.env, DATABASE_URL: action === 'create' ? '' : toConnectionString(cfg) },
});
process.exit(result.status === null ? 1 : result.status);
