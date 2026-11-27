/**
 * C-9 regression suite: SQLite-style transactions through PostgresAdapter must be real,
 * single-connection PostgreSQL transactions. Runs against the isolated *_test database.
 */
'use strict';

process.env.PG_TX_MAX_OPEN_MS = '400'; // must be set before the adapter is loaded (watchdog test)

const { PostgresAdapter, transformSqliteQuery } = require('../../core/database/db-adapter');
const { pool } = require('../../core/database/db-pg');
const { testQuery } = require('../helpers/test-db');
const { Client } = require('pg');
const { getPgConfig, getTestDatabaseName } = require('../../scripts/db/pg-env');

const db = new PostgresAdapter();
const TABLE = '_adapter_tx_probe';

const run = (sql, params = []) => new Promise((resolve, reject) => {
    db.run(sql, params, function (err) { if (err) reject(err); else resolve(this); });
});
const all = (sql, params = []) => new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows)));
});
/** Runs `body` inside db.serialize() and resolves with its result (like the db.js call sites). */
const inSerialize = (body) => new Promise((resolve, reject) => {
    db.serialize(() => { body().then(resolve, reject); });
});
const rows = async () => (await testQuery(`SELECT v FROM ${TABLE} ORDER BY id`)).rows.map((r) => r.v);
const idleInTransaction = async () => (await testQuery(
    "SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'"
)).rows[0].n;
const waitFor = async (predicate, ms = 2000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (await predicate()) return true; await new Promise((r) => setTimeout(r, 25)); }
    return false;
};

beforeAll(async () => {
    await testQuery(`CREATE TABLE IF NOT EXISTS ${TABLE} (id SERIAL PRIMARY KEY, v TEXT NOT NULL, doc JSONB)`);
});
beforeEach(async () => {
    await testQuery(`TRUNCATE ${TABLE} RESTART IDENTITY`);
});
afterAll(async () => {
    await testQuery(`DROP TABLE IF EXISTS ${TABLE}`);
});

describe('PostgresAdapter transactions (C-9)', () => {
    test('BEGIN ... COMMIT inside serialize is atomic and leaves no open transaction', async () => {
        await inSerialize(async () => {
            await run('BEGIN TRANSACTION');
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['a']);
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['b']);
            await run('COMMIT');
        });
        expect(await rows()).toEqual(['a', 'b']);
        expect(await waitFor(async () => (await idleInTransaction()) === 0)).toBe(true);
    });

    test('ROLLBACK discards every statement of the transaction', async () => {
        await inSerialize(async () => {
            await run('BEGIN TRANSACTION');
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['gone']);
            await run('ROLLBACK');
        });
        expect(await rows()).toEqual([]);
    });

    test('uncommitted work is invisible to other connections (all statements share one client)', async () => {
        const outside = new Client(getPgConfig({ database: getTestDatabaseName() }));
        await outside.connect();
        try {
            await inSerialize(async () => {
                await run('BEGIN TRANSACTION');
                await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['pending']);
                // Same transaction sees it, another session does not
                expect((await all(`SELECT v FROM ${TABLE}`)).map((r) => r.v)).toEqual(['pending']);
                expect((await outside.query(`SELECT v FROM ${TABLE}`)).rowCount).toBe(0);
                await run('COMMIT');
            });
            expect((await outside.query(`SELECT v FROM ${TABLE}`)).rowCount).toBe(1);
        } finally {
            await outside.end();
        }
    });

    test('a failed statement makes COMMIT report an error and nothing is persisted', async () => {
        let commitError = null;
        await inSerialize(async () => {
            await run('BEGIN TRANSACTION');
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['first']);
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, [null]).catch(() => {}); // NOT NULL violation
            commitError = await run('COMMIT').then(() => null, (e) => e);
        });
        expect(commitError).toBeInstanceOf(Error);
        expect(commitError.message).toMatch(/rolled back/i);
        expect(await rows()).toEqual([]);
        expect(await waitFor(async () => (await idleInTransaction()) === 0)).toBe(true);
    });

    test('statements issued after COMMIT run outside the transaction (on the pool)', async () => {
        await inSerialize(async () => {
            await run('BEGIN TRANSACTION');
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['in-tx']);
            await run('COMMIT');
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['after']);
        });
        expect(await rows()).toEqual(['in-tx', 'after']);
    });

    test('a read issued right after an un-awaited COMMIT sees the committed row (read-your-writes)', async () => {
        const row = await new Promise((resolve, reject) => {
            db.serialize(() => {
                db.run('BEGIN TRANSACTION');
                db.run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['visible'], function (err) {
                    if (err) return reject(err);
                    const id = this.lastID;
                    db.run('COMMIT'); // fire-and-forget, exactly like the legacy call sites
                    db.get(`SELECT v FROM ${TABLE} WHERE id = ?`, [id], (e, r) => (e ? reject(e) : resolve(r)));
                });
            });
        });
        expect(row).toEqual({ v: 'visible' });
    });

    test('COMMIT/ROLLBACK without an open transaction are harmless no-ops', async () => {
        await inSerialize(async () => {
            await expect(run('COMMIT')).resolves.toBeDefined();
            await expect(run('ROLLBACK')).resolves.toBeDefined();
        });
    });

    test('BEGIN outside db.serialize() is rejected instead of leaking a pooled connection', async () => {
        await expect(run('BEGIN TRANSACTION')).rejects.toThrow(/outside db\.serialize/);
    });

    test('nested BEGIN in the same scope is rejected', async () => {
        await inSerialize(async () => {
            await run('BEGIN TRANSACTION');
            await expect(run('BEGIN TRANSACTION')).rejects.toThrow(/Nested BEGIN/);
            await run('ROLLBACK');
        });
    });

    test('two serialize scopes run as independent transactions', async () => {
        await Promise.all([
            inSerialize(async () => {
                await run('BEGIN TRANSACTION');
                await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['kept']);
                await new Promise((r) => setTimeout(r, 50));
                await run('COMMIT');
            }),
            inSerialize(async () => {
                await run('BEGIN TRANSACTION');
                await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['dropped']);
                await run('ROLLBACK');
            }),
        ]);
        expect(await rows()).toEqual(['kept']);
    });

    test('a transaction left open is rolled back by the watchdog and frees its connection', async () => {
        await inSerialize(async () => {
            await run('BEGIN TRANSACTION');
            await run(`INSERT INTO ${TABLE} (v) VALUES (?)`, ['forgotten']);
            // no COMMIT / ROLLBACK
        });
        expect(await waitFor(async () => (await idleInTransaction()) === 0, 3000)).toBe(true);
        expect(await rows()).toEqual([]);
    });
});

describe('PostgresAdapter parameters and SQL translation', () => {
    test('array and object params are stored as JSON (not as PostgreSQL array literals)', async () => {
        await run(`INSERT INTO ${TABLE} (v, doc) VALUES (?, ?)`, ['arr', [{ name: 'Red', stock: 40 }]]);
        await run(`INSERT INTO ${TABLE} (v, doc) VALUES (?, ?)`, ['obj', { items: [{ name: 'Blue' }] }]);
        const docs = (await testQuery(`SELECT doc FROM ${TABLE} ORDER BY id`)).rows.map((r) => r.doc);
        expect(docs).toEqual([[{ name: 'Red', stock: 40 }], { items: [{ name: 'Blue' }] }]);
    });

    test.each([
        ["SELECT strftime('%H', timestamp) AS hour FROM messages", "TO_CHAR(timestamp, 'HH24')"],
        ["SELECT strftime('%Y-%m-%d', timestamp) AS day FROM ai_logs", "TO_CHAR(timestamp, 'YYYY-MM-DD')"],
        ["UPDATE campaigns SET paused_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')", 'paused_at = CURRENT_TIMESTAMP'],
        ["SELECT 1 WHERE now() > date('now', ?)", '(CURRENT_DATE + CAST($1 AS INTERVAL))'],
        ["SELECT 1 WHERE now() > datetime('now', '-7 days')", "(NOW() - INTERVAL '7 days')"],
    ])('translates %s', (sqlite, expected) => {
        expect(transformSqliteQuery(sqlite)).toContain(expected);
    });

    test('translated date queries execute on PostgreSQL', async () => {
        const statements = [
            ["SELECT strftime('%H', timestamp) AS hour, COUNT(*) FROM messages GROUP BY hour", []],
            ["SELECT strftime('%Y-%m-%d', timestamp) AS day FROM ai_logs WHERE timestamp > datetime('now', '-7 days')", []],
            ["SELECT COUNT(*) FROM ai_logs WHERE timestamp > date('now', ?)", ['-30 days']],
            ["UPDATE campaigns SET paused_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE id = ?", [0]],
        ];
        for (const [sql, params] of statements) {
            await expect(all(sql, params)).resolves.toBeDefined();
        }
    });
});

afterAll(async () => {
    await pool.end().catch(() => {});
});
