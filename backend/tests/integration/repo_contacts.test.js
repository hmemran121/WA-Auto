/**
 * B-4.3 customers domain, part B (tests first): contact history, stats, duplicates, merge and the
 * intelligence counters. Written against the adapter versions, kept green after the port.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const PFX = '88017880004';
const n = (i) => `${PFX}${String(i).padStart(2, '0')}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const ids = {};

const cleanup = async () => {
    await testQuery("DELETE FROM groups WHERE name LIKE 'b43con%'");
    await testQuery('DELETE FROM messages WHERE number LIKE $1', [`${PFX}%`]);
    await testQuery('DELETE FROM customers WHERE number LIKE $1', [`${PFX}%`]);
};

beforeAll(async () => {
    await cleanup();
    ids.a = (await q("INSERT INTO customers (name, number) VALUES ('Contact A', $1) RETURNING id", [n(1)]))[0].id;
    ids.b = (await q("INSERT INTO customers (name, number) VALUES ('Contact B', $1) RETURNING id", [n(2)]))[0].id;
    ids.c = (await q("INSERT INTO customers (name, number) VALUES ('Contact C', $1) RETURNING id", [n(3)]))[0].id;
    const g = (await q("INSERT INTO groups (name) VALUES ('b43con G') RETURNING id"))[0].id;
    ids.g = g;
    await testQuery('INSERT INTO contact_groups (contact_id, group_id) VALUES ($1, $2), ($3, $2)', [ids.a, g, ids.b]);
    for (let i = 0; i < 3; i++) {
        await testQuery("INSERT INTO messages (number, text, status, type) VALUES ($1, $2, 'read', $3)", [n(1), `m${i}`, i % 2 ? 'sent' : 'received']);
    }
    await testQuery("INSERT INTO messages (number, text, status, type) VALUES ($1, 'stranger', 'read', 'received')", [n(9)]);
});
afterAll(cleanup);

test('getContactStats: totals as strings (COUNT)', async () => {
    const s = await db.getContactStats();
    expect(Object.keys(s).sort()).toEqual(['receivedcount', 'sentcount', 'totalcontacts', 'totalgroups']);
    for (const v of Object.values(s)) expect(typeof v).toBe('string');
    const expected = (await q(`SELECT (SELECT COUNT(*) FROM customers) AS c, (SELECT COUNT(*) FROM groups) AS g,
        (SELECT COUNT(*) FROM messages WHERE type = 'sent') AS s, (SELECT COUNT(*) FROM messages WHERE type = 'received') AS r`))[0];
    expect(s).toEqual({ totalcontacts: expected.c, totalgroups: expected.g, sentcount: expected.s, receivedcount: expected.r });
});

test('getContactHistory: contact with groups + the last 100 messages, newest first', async () => {
    const out = await db.getContactHistory(ids.a);
    expect(out.contact).toMatchObject({ id: ids.a, name: 'Contact A', groupnames: 'b43con G', groupids: String(ids.g) });
    expect(out.history.map((m) => m.text)).toEqual(['m2', 'm1', 'm0']);
    expect((await db.getContactHistory(ids.c)).history).toEqual([]);
    await expect(db.getContactHistory(-1)).rejects.toThrow('Customer not found');
});

test('getContactHistoryByPhone: unknown numbers get an Anonymous contact with their messages', async () => {
    const known = await db.getContactHistoryByPhone(n(1));
    expect(known.contact).toMatchObject({ id: ids.a, groupnames: 'b43con G' });
    expect(known.history).toHaveLength(3);
    const unknown = await db.getContactHistoryByPhone(n(9));
    expect(unknown.contact).toEqual({ number: n(9), name: 'Anonymous', tags: '[]' });
    expect(unknown.history.map((m) => m.text)).toEqual(['stranger']);
});

test('getDuplicates: none while customers.number is UNIQUE', async () => {
    expect(await db.getDuplicates()).toEqual([]);
});

test('mergeContacts deletes the duplicates and their memberships (the primary is untouched)', async () => {
    expect(await db.mergeContacts(ids.a, [ids.b, ids.c])).toEqual({ success: true });
    expect((await q('SELECT id FROM customers WHERE number LIKE $1 ORDER BY id', [`${PFX}%`])).map((r) => r.id)).toEqual([ids.a]);
    expect((await q('SELECT contact_id FROM contact_groups WHERE group_id = $1', [ids.g])).map((r) => r.contact_id)).toEqual([ids.a]);
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(db.mergeContacts(ids.a, [])).rejects.toThrow(); // empty IN () is a syntax error, as before
    err.mockRestore();
});

test('getIntelligenceStats: six counters (strings), matching the same conditions', async () => {
    await testQuery('UPDATE customers SET interest_score = 80, price_sensitivity_score = 75, sentiment_score = 10, loyalty_score = 0 WHERE id = $1', [ids.a]);
    const s = await db.getIntelligenceStats();
    expect(Object.keys(s).sort()).toEqual(['bargainers', 'churn_risks', 'hot_leads', 'info_seekers', 'premium_buyers', 'total_intel_tracked']);
    for (const v of Object.values(s)) expect(typeof v).toBe('string');
    const hot = (await q("SELECT COUNT(*) AS count FROM customers WHERE interest_score > 70 OR lifecycle_stage = 'opportunity'"))[0].count;
    const bargainers = (await q('SELECT COUNT(*) AS count FROM customers WHERE price_sensitivity_score > 70'))[0].count;
    expect(s.hot_leads).toBe(hot);
    expect(s.bargainers).toBe(bargainers);
    expect(Number(s.hot_leads)).toBeGreaterThanOrEqual(1);
});
