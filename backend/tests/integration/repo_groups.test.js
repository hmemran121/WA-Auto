/**
 * B-4.3 groups domain (tests first): db.js group functions, written against the adapter versions and
 * kept green after the port to core/repositories/groups.js.
 * syncGroupContacts used to resolve before its statements ran (adapter prepare/finalize); the tests
 * check the final state after a short settle, so they hold for both versions.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const NUMS = ['8801788000201', '8801788000202', '8801788000203'];
const c = {};
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const settle = () => new Promise((r) => setTimeout(r, 400));
const members = async (groupId) => (await q('SELECT contact_id FROM contact_groups WHERE group_id = $1 ORDER BY contact_id', [groupId])).map((r) => r.contact_id);

const cleanup = async () => {
    await testQuery("DELETE FROM groups WHERE name LIKE 'b43grp%'");
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [NUMS]);
};

beforeAll(async () => {
    await cleanup();
    for (const [i, n] of NUMS.entries()) {
        c[i + 1] = (await q('INSERT INTO customers (name, number) VALUES ($1, $2) RETURNING id', [`Member ${i + 1}`, n]))[0].id;
    }
});
afterAll(cleanup);

test('addGroup resolves { id, name }; getGroups lists it; description defaults to empty', async () => {
    const g = await db.addGroup('b43grp Wholesale');
    expect(Object.keys(g)).toEqual(['id', 'name']);
    expect(g.name).toBe('b43grp Wholesale');
    expect(Number.isInteger(g.id)).toBe(true);
    const listed = (await db.getGroups()).find((x) => x.id === g.id);
    expect(listed).toMatchObject({ id: g.id, name: 'b43grp Wholesale', description: '' });
    const withDesc = await db.addGroup('b43grp Retail', 'shops');
    expect((await db.getGroups()).find((x) => x.id === withDesc.id).description).toBe('shops');
});

test('addContactToGroup is idempotent; getContactsByGroup carries every group of each member', async () => {
    const a = await db.addGroup('b43grp A');
    const b = await db.addGroup('b43grp B');
    expect(await db.addContactToGroup(c[1], a.id)).toEqual({ success: true });
    expect(await db.addContactToGroup(c[1], a.id)).toEqual({ success: true }); // already a member
    await db.addContactToGroup(c[1], b.id);
    await db.addContactToGroup(c[2], a.id);
    expect(await members(a.id)).toEqual([c[1], c[2]]);

    const rows = await db.getContactsByGroup(a.id);
    expect(rows.map((r) => r.id).sort((x, y) => x - y)).toEqual([c[1], c[2]]);
    const m1 = rows.find((r) => r.id === c[1]);
    expect(m1).toMatchObject({ number: NUMS[0], name: 'Member 1' });
    expect(m1.groupnames.split(',').sort()).toEqual(['b43grp A', 'b43grp B']);
    expect(m1.groupids.split(',').map(Number).sort((x, y) => x - y)).toEqual([a.id, b.id].sort((x, y) => x - y));
    expect(rows.find((r) => r.id === c[2]).groupnames).toBe('b43grp A');
    expect(await db.getContactsByGroup(-1)).toEqual([]);
});

test('addContactToGroup with an unknown contact rejects (foreign key)', async () => {
    const g = await db.addGroup('b43grp FK');
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    await expect(db.addContactToGroup(-12345, g.id)).rejects.toThrow();
    err.mockRestore();
});

test('syncGroupContacts replaces the membership; duplicates and unknown ids do not stop the others', async () => {
    const g = await db.addGroup('b43grp Sync');
    await db.addContactToGroup(c[3], g.id);
    const err = jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(await db.syncGroupContacts(g.id, [c[1], c[2], c[2], -999])).toEqual({ success: true });
    await settle();
    err.mockRestore();
    expect(await members(g.id)).toEqual([c[1], c[2]]);

    expect(await db.syncGroupContacts(g.id, [])).toEqual({ success: true });
    await settle();
    expect(await members(g.id)).toEqual([]);
});

test('since B-4.3 syncGroupContacts resolves after the write (no settle needed) and is atomic', async () => {
    const g = await db.addGroup('b43grp Atomic');
    await db.syncGroupContacts(g.id, [c[3], String(c[1])]);
    expect(await members(g.id)).toEqual([c[1], c[3]].sort((x, y) => x - y));
    for (let i = 0; i < 5; i++) {
        await db.syncGroupContacts(g.id, [c[2]]);
        expect(await members(g.id)).toEqual([c[2]]); // the DELETE never lands after the INSERT
    }
});

test('removeContactFromGroup only leaves that group; changes = rows removed', async () => {
    const a = await db.addGroup('b43grp R1');
    const b = await db.addGroup('b43grp R2');
    await db.addContactToGroup(c[1], a.id);
    await db.addContactToGroup(c[1], b.id);
    expect(await db.removeContactFromGroup(c[1], a.id)).toEqual({ success: true, changes: 1 });
    expect(await db.removeContactFromGroup(c[1], a.id)).toEqual({ success: true, changes: 0 });
    expect(await members(b.id)).toEqual([c[1]]);
    expect((await q('SELECT count(*)::int AS n FROM customers WHERE id = $1', [c[1]]))[0].n).toBe(1);
});

test('deleteGroup removes the group and its memberships, never the contacts', async () => {
    const g = await db.addGroup('b43grp Gone');
    await db.addContactToGroup(c[2], g.id);
    expect(await db.deleteGroup(g.id)).toEqual({ success: true });
    expect((await db.getGroups()).find((x) => x.id === g.id)).toBeUndefined();
    expect(await members(g.id)).toEqual([]);
    expect((await q('SELECT count(*)::int AS n FROM customers WHERE id = $1', [c[2]]))[0].n).toBe(1);
    expect(await db.deleteGroup(g.id)).toEqual({ success: true });
});
