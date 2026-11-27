/**
 * pg-env.js — shared helpers for DB tooling scripts (migrations, test DB reset).
 * Reads backend/.env without overriding variables that are already set, and never prints secrets.
 */
'use strict';

const path = require('path');
const dotenv = require('dotenv');

const BACKEND_DIR = path.join(__dirname, '..', '..');

/** Load backend/.env into a plain object (does not touch process.env). */
const readDotEnv = () => {
    try {
        return dotenv.parse(require('fs').readFileSync(path.join(BACKEND_DIR, '.env')));
    } catch (e) {
        return {};
    }
};

/**
 * Build a pg connection config. process.env wins over .env.
 * @param {{ database?: string, connectionString?: string }} [overrides]
 */
const getPgConfig = (overrides = {}) => {
    const fileEnv = readDotEnv();
    const get = (key, fallback) =>
        process.env[key] !== undefined && process.env[key] !== '' ? process.env[key] : (fileEnv[key] ?? fallback);

    if (overrides.connectionString) return { connectionString: overrides.connectionString };

    return {
        host: get('PG_HOST', 'localhost'),
        port: parseInt(get('PG_PORT', '5432'), 10),
        user: get('PG_USER', 'postgres'),
        password: get('PG_PASSWORD', ''),
        database: overrides.database || get('PG_DATABASE', ''),
    };
};

/** Turn a config into a postgres:// URL (used to hand credentials to child processes via env only). */
const toConnectionString = (cfg) => {
    if (cfg.connectionString) return cfg.connectionString;
    const auth = `${encodeURIComponent(cfg.user)}${cfg.password ? ':' + encodeURIComponent(cfg.password) : ''}`;
    return `postgres://${auth}@${cfg.host}:${cfg.port}/${encodeURIComponent(cfg.database)}`;
};

/** Name of the database the test suite uses. */
const getTestDatabaseName = () => {
    const fileEnv = readDotEnv();
    return process.env.PG_TEST_DATABASE || fileEnv.PG_TEST_DATABASE || 'wa_auto_test';
};

/** Files in migrations/ that are not migrations (dotfiles, docs). */
const MIGRATION_IGNORE_PATTERN = '(\\..*)|(.*\\.md)';

module.exports = { BACKEND_DIR, readDotEnv, getPgConfig, toConnectionString, getTestDatabaseName, MIGRATION_IGNORE_PATTERN };
