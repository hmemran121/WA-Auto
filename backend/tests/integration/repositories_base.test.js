/**
 * B-4.2: repository base (query helpers, transactions, SQLite-ism guard) and the example settings
 * repository, against the test DB. The settings repo must give the same results as db.js.
 */
'use strict';

const base = require('../../core/repositories/base');
const settings = require('../../core/repositories/settings');
const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const PREFIX = 'b42_test_';
const cleanup = () => testQuery('DELETE FROM app_settings WHERE key LIKE $1', [`${PREFIX}%`]);

beforeAll(cleanup);
afterAll(cleanup);

describe('base', () => {
    test('one / many / changes / query', async () => {
        expect(await base.one('SELECT $1::int + 1 AS n', [41])).toEqual({ n: 42 });
        expect(await base.one('SELECT 1 AS n WHERE false')).toBeNull();
        expect(await base.many('SELECT generate_series(1, 3) AS n')).toEqual([{ n: 1 }, { n: 2 }, { n: 3 }]);
        await base.query('INSERT INTO app_settings (key, value) VALUES ($1, $2)', [`${PREFIX}a`, 'x']);
        expect(await base.changes('UPDATE app_settings SET value = $2 WHERE key = $1', [`${PREFIX}a`, 'y'])).toBe(1);
        expect(await base.changes('UPDATE app_settings SET value = $2 WHERE key = $1', [`${PREFIX}missing`, 'y'])).toBe(0);
    });

    test.each([
        "INSERT OR IGNORE INTO t (a) VALUES (1)",
        "insert or replace into t (a) values (1)",
        "SELECT strftime('%Y', created_at) FROM t",
        "SELECT * FROM t WHERE created_at > datetime('now', '-1 day')",
        'SELECT last_insert_rowid()',
    ])('SQLite syntax is refused before it reaches the DB: %s', async (sql) => {
        await expect(base.query(sql)).rejects.toThrow(/SQLite syntax/);
    });

    test('PostgreSQL syntax passes the guard', () => {
        expect(() => base.assertPgSql("INSERT INTO t (a) VALUES ($1) ON CONFLICT DO NOTHING RETURNING id")).not.toThrow();
        expect(() => base.assertPgSql("SELECT now() - interval '1 day', to_char(now(), 'YYYY')")).not.toThrow();
    });

    test('withTransaction commits, and a nested call joins the same transaction', async () => {
        const out = await base.withTransaction(async (tx) => {
            await settings.setSetting(`${PREFIX}tx1`, 'one', tx);
            return base.withTransaction(async (inner) => {
                expect(inner.client).toBe(tx.client);
                await settings.setSetting(`${PREFIX}tx2`, 'two', inner);
                return 'done';
            }, tx);
        });
        expect(out).toBe('done');
        expect(await settings.getSetting(`${PREFIX}tx1`)).toBe('one');
        expect(await settings.getSetting(`${PREFIX}tx2`)).toBe('two');
    });

    test('withTransaction rolls everything back when the callback throws', async () => {
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        await expect(base.withTransaction(async (tx) => {
            await settings.setSetting(`${PREFIX}rolled`, 'x', tx);
            expect(await settings.getSetting(`${PREFIX}rolled`, tx)).toBe('x'); // visible inside
            throw new Error('boom');
        })).rejects.toThrow('boom');
        err.mockRestore();
        expect(await settings.getSetting(`${PREFIX}rolled`)).toBeNull();
    });

    test('tenantOf', () => {
        expect(base.tenantOf()).toBeNull();
        expect(base.tenantOf({})).toBeNull();
        expect(base.tenantOf({ tenantId: 't-1' })).toBe('t-1');
    });
});

describe('settings repository (same results as db.js)', () => {
    test('a missing key is null in both', async () => {
        expect(await settings.getSetting(`${PREFIX}none`)).toBeNull();
        expect(await db.getSetting(`${PREFIX}none`)).toBeNull();
    });

    test('set through the repo is read by db.js, and the other way round; values are stored as text', async () => {
        expect(await settings.setSetting(`${PREFIX}n`, 0.95)).toEqual({ success: true });
        expect(await db.getSetting(`${PREFIX}n`)).toBe('0.95');

        await db.setSetting(`${PREFIX}b`, true);
        expect(await settings.getSetting(`${PREFIX}b`)).toBe('true');
    });

    test('setSetting replaces an existing value (upsert)', async () => {
        await settings.setSetting(`${PREFIX}u`, 'first');
        await settings.setSetting(`${PREFIX}u`, 'second');
        expect(await settings.getSetting(`${PREFIX}u`)).toBe('second');
        expect((await testQuery('SELECT count(*)::int AS n FROM app_settings WHERE key = $1', [`${PREFIX}u`])).rows[0].n).toBe(1);
    });

    test('getAllSettings returns the same map as db.js', async () => {
        await settings.setSetting(`${PREFIX}all`, 'v');
        const [fromRepo, fromDb] = await Promise.all([settings.getAllSettings(), db.getAllSettings()]);
        expect(fromRepo).toEqual(fromDb);
        expect(fromRepo[`${PREFIX}all`]).toBe('v');
    });
});
