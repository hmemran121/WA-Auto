/**
 * B-4.3 customers domain, part A (tests first): db.js customer functions, written against the adapter
 * versions and kept green after the port to core/repositories/customers.js.
 * Where db.js defined a function twice, the later (live) definition is what is pinned here.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const PFX = '88017880003';
const n = (i) => `${PFX}${String(i).padStart(2, '0')}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const row = async (number) => (await q('SELECT * FROM customers WHERE number = $1', [number]))[0];
const settle = () => new Promise((r) => setTimeout(r, 300));

const cleanup = async () => {
    await testQuery("DELETE FROM groups WHERE name LIKE 'b43cust%'");
    await testQuery('DELETE FROM customers WHERE number LIKE $1', [`${PFX}%`]);
};
beforeAll(cleanup);
afterAll(cleanup);

describe('create, read, update', () => {
    test('addCustomer formats the number and resolves { id }; a duplicate number is ignored (id null)', async () => {
        const out = await db.addCustomer({ name: 'Rahim', number: `0${n(1).slice(3)}`, email: 'r@x.test', city: 'Dhaka', companyName: 'Fish Co' });
        expect(Object.keys(out)).toEqual(['id']);
        expect(Number.isInteger(out.id)).toBe(true);
        expect(await row(n(1))).toMatchObject({ id: out.id, name: 'Rahim', email: 'r@x.test', city: 'Dhaka', company_name: 'Fish Co' });
        expect((await row(n(1))).saved_addresses).toEqual([]);
        expect(await db.addCustomer({ name: 'Other', number: n(1) })).toEqual({ id: null });
        expect((await row(n(1))).name).toBe('Rahim');
    });

    test('getCustomers includes the comma-separated groups of each customer', async () => {
        const c = await row(n(1));
        const g = await db.addGroup('b43cust VIP');
        await db.addContactToGroup(c.id, g.id);
        const listed = (await db.getCustomers()).find((x) => x.id === c.id);
        expect(listed).toMatchObject({ number: n(1), groupnames: 'b43cust VIP', groupids: String(g.id) });
        await db.addCustomer({ name: 'Loner', number: n(2) });
        expect((await db.getCustomers()).find((x) => x.number === n(2))).toMatchObject({ groupnames: null, groupids: null });
    });

    test('updateCustomer changes only the given fields; nothing given = { success } without changes', async () => {
        const c = await row(n(2));
        expect(await db.updateCustomer(c.id, { name: 'Loner 2', city: 'Khulna', companyName: 'Co' })).toEqual({ success: true, changes: 1 });
        expect(await row(n(2))).toMatchObject({ name: 'Loner 2', city: 'Khulna', company_name: 'Co', email: null });
        expect(await db.updateCustomer(c.id, {})).toEqual({ success: true });
        expect(await db.updateCustomer(-1, { name: 'x' })).toEqual({ success: true, changes: 0 });
        await db.updateCustomer(c.id, { number: `+${n(3)}` });
        expect((await row(n(3))).id).toBe(c.id);
        await db.updateCustomer(c.id, { number: n(2) });
    });

    test('getCustomerByNumber (live definition: the number is used as given) and undefined when missing', async () => {
        expect((await db.getCustomerByNumber(n(1))).name).toBe('Rahim');
        expect(await db.getCustomerByNumber(`0${n(1).slice(3)}`)).toBeUndefined(); // not formatted
        expect(await db.getCustomerByNumber(n(99))).toBeUndefined();
    });

    test('updateCustomerTags stores the value as given (the frontend sends a JSON string)', async () => {
        const c = await row(n(1));
        expect(await db.updateCustomerTags(c.id, JSON.stringify(['VIP', 'Lead']))).toEqual({ success: true });
        expect((await row(n(1))).tags).toEqual(['VIP', 'Lead']);
    });

    test('updateCustomerScore sets engagement_score', async () => {
        const c = await row(n(1));
        expect(await db.updateCustomerScore(c.id, 77)).toEqual({ success: true });
        expect((await row(n(1))).engagement_score).toBe(77);
    });
});

describe('syncCustomer', () => {
    test('creates, keeps, upgrades a generic name, never downgrades', async () => {
        expect(await db.syncCustomer(null, n(10))).toMatchObject({ action: 'created' });
        const id = (await row(n(10))).id;
        expect((await row(n(10))).name).toBe('Unknown');
        expect(await db.syncCustomer('Guest', n(10))).toEqual({ id, action: 'none' });
        expect(await db.syncCustomer('Karim', n(10))).toEqual({ id, action: 'updated_name' });
        expect(await db.syncCustomer('Unknown', n(10))).toEqual({ id, action: 'none' });
        expect(await db.syncCustomer('Somebody Else', n(10))).toEqual({ id, action: 'none' });
        expect((await row(n(10))).name).toBe('Karim');
    });

    test('created resolves { id, action }; groups and non-numbers are skipped', async () => {
        const out = await db.syncCustomer('New', n(11));
        expect(Object.keys(out)).toEqual(['id', 'action']);
        expect(Number.isInteger(out.id)).toBe(true);
        expect(await db.syncCustomer('Group', '120363400000000777')).toEqual({ id: null, action: 'skipped' });
        expect(await db.syncCustomer('x', '12')).toEqual({ id: null, action: 'skipped' });
    });
});

describe('saved addresses', () => {
    test('add (new / again), verify, remove', async () => {
        expect(await db.manageSavedAddress(n(1), 'add', { address: ' House 5, Road 2 ', tag: 'Office' })).toEqual({ success: true, count: 1 });
        let list = (await row(n(1))).saved_addresses;
        expect(list).toEqual([expect.objectContaining({ address: 'House 5, Road 2', tag: 'Office', is_verified: false, usage_count: 1 })]);
        expect(typeof list[0].created_at).toBe('string');

        expect(await db.manageSavedAddress(n(1), 'add', { address: 'House 5, Road 2' })).toEqual({ success: true, count: 1 });
        await db.manageSavedAddress(n(1), 'add', { address: 'Mirpur 10' });
        list = (await row(n(1))).saved_addresses;
        expect(list.map((a) => [a.address, a.tag, a.usage_count])).toEqual([['House 5, Road 2', 'Office', 2], ['Mirpur 10', 'Home', 1]]);

        await db.manageSavedAddress(n(1), 'verify', { address: 'Mirpur 10 ' });
        expect((await row(n(1))).saved_addresses[1].is_verified).toBe(true);
        expect(await db.manageSavedAddress(n(1), 'remove', { address: 'House 5, Road 2' })).toEqual({ success: true, count: 1 });
        expect(await db.manageSavedAddress(n(1), 'unknown-action', { address: 'x' })).toEqual({ success: true, count: 1 });
    });

    test('an unknown customer: the list starts empty and nothing is stored', async () => {
        expect(await db.manageSavedAddress(n(98), 'add', { address: 'Nowhere' })).toEqual({ success: true, count: 1 });
        expect(await row(n(98))).toBeUndefined();
    });
});

describe('AI status, metrics, intel', () => {
    test('getCustomerAIStatus: defaults for unknown numbers; formats the number', async () => {
        expect(await db.getCustomerAIStatus(n(97))).toEqual({ ai_paused: 0, handover_requested: 0 });
        expect(await db.updateCustomerAIStatusByNumber(`0${n(1).slice(3)}`, { ai_paused: 1 })).toEqual({ success: true });
        expect(await db.getCustomerAIStatus(n(1))).toEqual({ ai_paused: 1, handover_requested: 0 });
        await db.updateCustomerAIStatusByNumber(n(1), { ai_paused: 0, handover_requested: 1 });
        expect(await db.getCustomerAIStatus(n(1))).toEqual({ ai_paused: 0, handover_requested: 1 });
        expect(await db.updateCustomerAIStatusByNumber(n(1), {})).toEqual({ success: true });
    });

    test('updateCustomerMetrics sets only the given scores', async () => {
        expect(await db.updateCustomerMetrics(n(1), { interest_score: 40, loyalty_score: 5 })).toEqual({ success: true });
        expect(await row(n(1))).toMatchObject({ interest_score: 40, loyalty_score: 5, engagement_score: 77 });
        await db.updateCustomerMetrics(n(1), { price_sensitivity_score: 90, engagement_score: 10 });
        expect(await row(n(1))).toMatchObject({ price_sensitivity_score: 90, engagement_score: 10, interest_score: 40 });
        expect(await db.updateCustomerMetrics(n(1), {})).toEqual({ success: true });
    });

    test('updateCustomerIntel: fields from the extract block, tag merge, lead -> prospect with an address', async () => {
        await db.syncCustomer('Lead Person', n(20));
        await testQuery("UPDATE customers SET lifecycle_stage = 'lead', tags = '[\"old\"]' WHERE number = $1", [n(20)]);
        const out = await db.updateCustomerIntel(n(20), {
            tags: ['new', 'old'], sentiment_score: 7, funnel_notes: 'asked price',
            extract: { name: 'Lead Person', address: 'Uttara', city: 'Dhaka', email: 'l@x.test' },
        });
        expect(out).toEqual({ success: true, changes: 1, upgraded: true });
        await settle(); // the tag merge was not awaited by the adapter version
        expect(await row(n(20))).toMatchObject({
            name: 'Lead Person', address: 'Uttara', city: 'Dhaka', email: 'l@x.test', funnel_notes: 'asked price',
            lifecycle_stage: 'prospect', tags: ['old', 'new'],
        });
        expect((await row(n(20))).sentiment_score).toBe(7);
    });

    test('updateCustomerIntel: explicit stage wins; same stage = upgraded false; nothing to set = { success }', async () => {
        expect(await db.updateCustomerIntel(n(20), { lifecycle_stage: 'customer' })).toEqual({ success: true, changes: 1, upgraded: true });
        expect(await db.updateCustomerIntel(n(20), { lifecycle_stage: 'customer' })).toEqual({ success: true, changes: 1, upgraded: false });
        expect(await db.updateCustomerIntel(n(20), {})).toEqual({ success: true });
        expect(await db.updateCustomerIntel(n(20), { tags: ['only-tags'] })).toEqual({ success: true });
        await settle();
        expect((await row(n(20))).tags).toEqual(['old', 'new', 'only_tags']); // tags are normalized (Phase 2)
    });

    test('tags: normalized to snake_case (Bangla kept), deduplicated, at most 20 with the newest kept', async () => {
        const repo = require('../../core/repositories/customers');
        expect(repo.normalizeTag(' Price Asked ')).toBe('price_asked');
        expect(repo.normalizeTag('Not-Interested!!')).toBe('not_interested');
        expect(repo.normalizeTag('দাম জানতে চায়')).toBe('দাম_জানতে_চায়');
        expect(repo.normalizeTag('x'.repeat(50))).toHaveLength(30);
        const many = Array.from({ length: 25 }, (_, i) => `t${i}`);
        const merged = repo.mergeTags(['old', 'Old'], many);
        expect(merged).toHaveLength(20);
        expect(merged[19]).toBe('t24');
        expect(merged).not.toContain('old');

        await testQuery("UPDATE customers SET tags = '[\"interested\"]' WHERE number = $1", [n(20)]);
        expect(await db.addCustomerTags(n(20), ['Campaign Replied', 'interested'])).toBe(true);
        expect((await row(n(20))).tags).toEqual(['interested', 'campaign_replied']);
        expect(await db.addCustomerTags(n(95), ['x'])).toBe(false);
    });

    test('updateCustomerIntel for an unknown number changes nothing', async () => {
        expect(await db.updateCustomerIntel(n(96), { name: 'Ghost' })).toEqual({ success: true, changes: 0, upgraded: undefined });
        expect(await row(n(96))).toBeUndefined();
    });
});

describe('bulk add and delete', () => {
    test('bulkAddContactsWithGroup syncs each contact and adds it to the group', async () => {
        const g = await db.addGroup('b43cust Bulk');
        const out = await db.bulkAddContactsWithGroup([{ name: 'B1', number: n(30) }, { name: 'B2', number: `0${n(31).slice(3)}` }], g.id);
        expect(out.map((r) => r.action)).toEqual(['created', 'created']);
        expect((await db.getContactsByGroup(g.id)).map((c) => c.number).sort()).toEqual([n(30), n(31)]);
        expect((await db.bulkAddContactsWithGroup([{ name: 'B1', number: n(30) }], null))[0].action).toBe('none');
    });

    test('deleteCustomer removes the customer and their memberships', async () => {
        const c = await row(n(30));
        expect(await db.deleteCustomer(c.id)).toEqual({ success: true });
        expect(await row(n(30))).toBeUndefined();
        expect(await q('SELECT * FROM contact_groups WHERE contact_id = $1', [c.id])).toEqual([]);
        expect(await db.deleteCustomer(c.id)).toEqual({ success: true });
    });

    test('bulkDeleteCustomers reports how many were deleted', async () => {
        const ids = [(await row(n(31))).id, (await row(n(11))).id, -5];
        expect(await db.bulkDeleteCustomers(ids)).toEqual({ success: true, deleted: 2 });
        expect(await db.bulkDeleteCustomers([])).toEqual({ success: true, deleted: 0 });
        expect(await db.bulkDeleteCustomers(null)).toEqual({ success: true, deleted: 0 });
    });
});
