/**
 * test-db-guard.js — hard stop that keeps tests away from real databases.
 *
 * Rule: whenever code runs in a test context (NODE_ENV=test or under Jest), the PostgreSQL
 * database it connects to MUST have a name ending in "_test". Anything else throws before a
 * single query is sent. This is enforced inside db-pg.js, so it holds for every module that
 * uses the shared pool, no matter how the test was started.
 */
'use strict';

const TEST_DB_SUFFIX = '_test';

const isTestContext = (env = process.env) =>
    env.NODE_ENV === 'test' || env.JEST_WORKER_ID !== undefined;

/**
 * Returns the database name a pg config / connection string points at.
 * @param {{ connectionString?: string, database?: string }} cfg
 */
const resolveDatabaseName = (cfg) => {
    if (cfg.connectionString) {
        try {
            const url = new URL(cfg.connectionString);
            return decodeURIComponent(url.pathname.replace(/^\//, ''));
        } catch (e) {
            return '';
        }
    }
    return cfg.database || '';
};

/**
 * Throws if we are in a test context and the target database is not a *_test database.
 * @param {{ connectionString?: string, database?: string }} cfg
 * @param {NodeJS.ProcessEnv} [env]
 */
const assertSafeTestDatabase = (cfg, env = process.env) => {
    if (!isTestContext(env)) return;
    const name = resolveDatabaseName(cfg);
    if (!name || !name.endsWith(TEST_DB_SUFFIX)) {
        throw new Error(
            `[TEST-DB-GUARD] Refusing to connect: tests may only use a database whose name ends in ` +
            `"${TEST_DB_SUFFIX}", but the target is "${name || '(unknown)'}". ` +
            `Run tests through "npm test" (which sets PG_DATABASE from PG_TEST_DATABASE, default ` +
            `"wa_auto_test"), or set PG_TEST_DATABASE / TEST_DATABASE_URL explicitly.`
        );
    }
};

module.exports = {
    TEST_DB_SUFFIX,
    isTestContext,
    resolveDatabaseName,
    assertSafeTestDatabase,
};
