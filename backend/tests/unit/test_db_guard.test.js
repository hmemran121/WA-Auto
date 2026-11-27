/**
 * Proves the test-DB safety rail: under test, nothing may connect to a non-*_test database.
 */
'use strict';

const path = require('path');
const { spawnSync } = require('child_process');
const {
    isTestContext,
    resolveDatabaseName,
    assertSafeTestDatabase,
} = require('../../core/database/test-db-guard');

const TEST_ENV = { NODE_ENV: 'test' };

describe('test-db-guard', () => {
    test('detects test context from NODE_ENV or Jest worker id', () => {
        expect(isTestContext({ NODE_ENV: 'test' })).toBe(true);
        expect(isTestContext({ JEST_WORKER_ID: '1' })).toBe(true);
        expect(isTestContext({ NODE_ENV: 'production' })).toBe(false);
        expect(isTestContext({})).toBe(false);
    });

    test('resolves the database name from a config object or a connection string', () => {
        expect(resolveDatabaseName({ database: 'wa_auto_test' })).toBe('wa_auto_test');
        expect(resolveDatabaseName({ connectionString: 'postgres://u:p@host:5432/wa_auto_prod' })).toBe('wa_auto_prod');
        expect(resolveDatabaseName({ connectionString: 'postgres://u@host/my%5Ftest' })).toBe('my_test');
        expect(resolveDatabaseName({ connectionString: 'not a url' })).toBe('');
        expect(resolveDatabaseName({})).toBe('');
    });

    test('allows *_test databases in a test context', () => {
        expect(() => assertSafeTestDatabase({ database: 'wa_auto_test' }, TEST_ENV)).not.toThrow();
        expect(() => assertSafeTestDatabase({ connectionString: 'postgres://u@h/x_test' }, TEST_ENV)).not.toThrow();
    });

    test.each([
        [{ database: 'wa_auto_prod' }],
        [{ database: 'wa_auto_test_backup' }],
        [{ database: '' }],
        [{}],
        [{ connectionString: 'postgres://u:p@h:5432/wa_auto_prod' }],
        [{ connectionString: 'garbage' }],
    ])('refuses %j in a test context', (cfg) => {
        expect(() => assertSafeTestDatabase(cfg, TEST_ENV)).toThrow(/TEST-DB-GUARD/);
    });

    test('does nothing outside a test context (production keeps working)', () => {
        expect(() => assertSafeTestDatabase({ database: 'wa_auto_prod' }, { NODE_ENV: 'production' })).not.toThrow();
    });

    test('db-pg.js refuses to load when a test process points at the real database', () => {
        // Separate process so this file's own (safe) pool is not involved. No query is ever sent:
        // the guard throws at module load, before the pool is created.
        const dbPg = path.join(__dirname, '../../core/database/db-pg.js');
        const result = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(dbPg)})`], {
            env: { ...process.env, NODE_ENV: 'test', PG_DATABASE: 'wa_auto_prod', DATABASE_URL: '' },
            encoding: 'utf8',
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/TEST-DB-GUARD.*wa_auto_prod/);
    });
});
