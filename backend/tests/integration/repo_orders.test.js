/**
 * B-4.3 orders domain (tests first): order reads, the customer's financial snapshot and ledger, the debt
 * chain (merged orders) and the customer LTV recalculation of db.js, written against the adapter versions and
 * kept green after the port to core/repositories/orders.js. Money results are pinned exactly on a fixed set
 * of orders and payments (the "before / after sums" check of the plan).
 */
'use strict';

const db = require('../../db');
const { testQuery, truncateTables } = require('../helpers/test-db');

const N = '8801788000977';
const N_EMPTY = '8801788000978';
const N3 = '8801788000979';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const ids = {};

// The customer ledger is append-only (rows cannot be deleted), so the order tables are truncated, as the
// other order tests do.
const cleanup = async () => {
    await truncateTables(['orders', 'order_payments', 'order_logs', 'customer_ledger_entries']);
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [[N, N_EMPTY, N3]]);
};

const order = async (fields) => {
    const row = { customer_number: N, status: 'pending', total_amount: 0, ...fields };
    const cols = Object.keys(row);
    return (await q(`INSERT INTO orders (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row)))[0].id;
};
const at = (minutesAgo) => new Date(Date.now() - minutesAgo * 60000).toISOString();

beforeAll(async () => {
    await cleanup();
    await q(`INSERT INTO customers (number, name, address, engagement_score, last_purchase, tags) VALUES ($1, 'Rahim', 'Old Road 1', 60, '2026-11-01T10:00:00Z', '["vip"]')`, [N]);
    await q(`INSERT INTO customers (number, name, engagement_score) VALUES ($1, NULL, 5)`, [N_EMPTY]);
    // A chain: A (merged into B) → B (merged into C) → C (the active master)
    ids.C = await order({ status: 'pending', total_amount: 1500, amount_paid: 100, created_at: at(10), shipping_address: 'New Road 9' });
    ids.B = await order({ status: 'merged', total_amount: 700, amount_paid: 0, is_debt_transferred: 1, debt_source_order_id: ids.C, created_at: at(30) });
    ids.A = await order({ status: 'merged', total_amount: 560, amount_paid: 60, is_debt_transferred: 1, debt_source_order_id: ids.B, created_at: at(50) });
    ids.D = await order({ status: 'delivered', total_amount: 1000, amount_paid: 1000, created_at: at(90) });
    ids.E = await order({ status: 'returned', total_amount: 300, amount_paid: 0, created_at: at(120) });
    ids.F = await order({ status: 'delivered', total_amount: 400, amount_paid: 150, created_at: at(150) });
    await q(`INSERT INTO order_payments (order_id, amount, payment_date, method, notes) VALUES
                ($1, 100, $4, 'cash', NULL),
                ($2, 60, $5, 'transfer', 'Merged Order #12345 balance'),
                ($3, 1000, $6, 'bkash', 'paid')`, [ids.C, ids.A, ids.D, at(9), at(49), at(89)]);
    await q(`INSERT INTO order_logs (order_id, action, note, timestamp) VALUES
                ($1, 'merge', 'Debt moved: 560 TK', $3),
                ($2, 'merge', NULL, $4),
                ($1, 'restoration', 'restored', $5),
                ($1, 'status', 'x', $5)`, [ids.A, ids.B, at(40), at(20), at(45)]);
});
afterAll(cleanup);

describe('order reads', () => {
    test('getOrders: all or one customer, newest first, with name and address (order address first)', async () => {
        const mine = await db.getOrders(N);
        expect(mine.map((o) => o.id)).toEqual([ids.C, ids.B, ids.A, ids.D, ids.E, ids.F]);
        expect(mine[0]).toMatchObject({ customer_name: 'Rahim', customer_address: 'New Road 9', total_amount: 1500, amount_paid: 100 });
        expect(mine[1].customer_address).toBe('Old Road 1');
        const all = await db.getOrders();
        expect(all.filter((o) => o.customer_number === N).map((o) => o.id)).toEqual(mine.map((o) => o.id));
        expect(await db.getOrders('8801700000000')).toEqual([]);
    });

    test('getOrderById: one order; missing is undefined', async () => {
        expect(await db.getOrderById(ids.C)).toMatchObject({ id: ids.C, customer_name: 'Rahim', customer_address: 'New Road 9', status: 'pending' });
        expect(await db.getOrderById(999999999)).toBeUndefined();
    });

    test('verifyOrder, appendOrderNote, getOrderLogs, getOrderPayments', async () => {
        expect(await db.verifyOrder(ids.F, true)).toEqual({ success: true, changes: 1 });
        expect((await db.getOrderById(ids.F)).human_verified).toBe(1);
        expect(await db.verifyOrder(ids.F, 0)).toEqual({ success: true, changes: 1 });
        expect((await db.getOrderById(ids.F)).human_verified).toBe(0);
        expect(await db.verifyOrder(999999999, 1)).toEqual({ success: true, changes: 0 });

        expect(await db.appendOrderNote(ids.F, 'first')).toEqual({ success: true, changes: 1 });
        await db.appendOrderNote(ids.F, 'second');
        expect((await db.getOrderById(ids.F)).order_notes).toBe('\nfirst\nsecond');

        const logs = await db.getOrderLogs(ids.A);
        expect(logs.map((l) => l.action)).toEqual(['merge', 'restoration', 'status']);
        expect(await db.getOrderLogs(999999999)).toEqual([]);

        const pays = await db.getOrderPayments(ids.D);
        expect(pays).toHaveLength(1);
        expect(pays[0]).toMatchObject({ amount: 1000, method: 'bkash', notes: 'paid', kind: 'payment' });
    });

    test('getPreviousUnpaidOrders: older open orders with money due, oldest first', async () => {
        // "previous" means a lower id; transferred orders count only when their debt went to the current one
        expect(await db.getPreviousUnpaidOrders(N, ids.C)).toEqual([]);
        expect((await db.getPreviousUnpaidOrders(N, ids.B)).map((r) => r.id)).toEqual([ids.C]);
        expect((await db.getPreviousUnpaidOrders(N)).map((r) => r.id)).toEqual([ids.F, ids.C]);
        const x = await order({ customer_number: N3, status: 'pending', total_amount: 50, created_at: at(200) });
        const paid = await order({ customer_number: N3, status: 'delivered', total_amount: 80, amount_paid: 80, created_at: at(190) });
        const y = await order({ customer_number: N3, status: 'shipped', total_amount: 90, created_at: at(180) });
        const z = await order({ customer_number: N3, status: 'pending', total_amount: 10, created_at: at(5) });
        await testQuery('UPDATE orders SET is_debt_transferred = 1, debt_source_order_id = $2 WHERE id = $1', [x, z]);
        expect((await db.getPreviousUnpaidOrders(N3, z)).map((r) => r.id)).toEqual([x, y]);
        expect((await db.getPreviousUnpaidOrders(N3, y)).map((r) => r.id)).toEqual([]);
        expect(paid).toBeGreaterThan(x);
    });
});

describe('personalisation', () => {
    test('known customer with an order, unknown number, customer without orders', async () => {
        await testQuery('UPDATE orders SET tracking_id = $2 WHERE id = $1', [ids.C, 'TRK1']);
        const p = await db.getPersonalizationData(N);
        expect(Object.keys(p)).toEqual(['name', 'engagement', 'history', 'tags', 'last_order']);
        expect(p).toMatchObject({ name: 'Rahim', engagement: 'VIP', tags: ['vip'] });
        expect(p.history).toEqual(new Date('2026-11-01T10:00:00Z'));
        expect(p.last_order).toMatchObject({ status: 'pending', tracking: 'TRK1', amount: 1500 });
        expect(await db.getPersonalizationData('8801700000000')).toEqual({ name: 'Guest', engagement: 'new', history: null, last_order: null });
        expect(await db.getPersonalizationData(N_EMPTY)).toEqual({ name: 'Friend', engagement: 'New', history: null, tags: [], last_order: null });
    });
});

describe('money: financial snapshot, ledger, LTV (exact sums)', () => {
    test('getCustomerFinancialDNA', async () => {
        // not transferred: C (pending 1500/100), D (delivered 1000/1000), E (returned 300), F (delivered 400/150)
        expect(await db.getCustomerFinancialDNA(N)).toEqual({ totalOrders: '4', ltv: 1400, totalDue: 1650, returnRate: 25, trustScore: 95 });
        expect(await db.getCustomerFinancialDNA(N_EMPTY)).toEqual({ totalOrders: '0', ltv: 0, totalDue: 0, returnRate: 0, trustScore: 100 });
    });

    test('getCustomerFinancialLedger: billing, return, payment (with merge anchor) and transfer events, newest first', async () => {
        const spy = jest.spyOn(console, 'log').mockImplementation(() => {});
        const events = await db.getCustomerFinancialLedger(N);
        spy.mockRestore();
        const pick = (e) => [e.type, e.order_id, e.amount];
        expect(events.map(pick)).toEqual([
            ['PAYMENT', ids.C, 100],
            ['BILLING', ids.C, 1500],
            ['TRANSFER', ids.B, 0],
            ['BILLING', ids.B, 700],
            ['TRANSFER', ids.A, 560],
            ['PAYMENT', ids.A, 60],
            ['BILLING', ids.A, 560],
            ['PAYMENT', ids.D, 1000],
            ['BILLING', ids.D, 1000],
            ['BILLING', ids.E, 300],
            ['RETURN', ids.E, -300],
            ['BILLING', ids.F, 400],
        ]);
        const transfer = events.find((e) => e.type === 'PAYMENT' && e.order_id === ids.A);
        expect(transfer).toEqual({ type: 'PAYMENT', timestamp: expect.any(Date), amount: 60, order_id: ids.A, source_order_id: 12345, method: 'transfer', note: 'Merged Order #12345 balance' });
        expect(events.find((e) => e.type === 'PAYMENT' && e.order_id === ids.C)).toMatchObject({ source_order_id: null, note: `Payment for Order #${ids.C}` });
        expect(events.find((e) => e.type === 'BILLING' && e.order_id === ids.C)).toEqual({ type: 'BILLING', timestamp: expect.any(Date), amount: 1500, order_id: ids.C, status: 'pending', address: 'New Road 9', note: `Order #${ids.C} placed` });
        expect(events.find((e) => e.type === 'RETURN')).toEqual({ type: 'RETURN', timestamp: expect.any(Date), amount: -300, order_id: ids.E, address: null, note: `Order #${ids.E} returned` });
        expect(events.find((e) => e.type === 'TRANSFER' && e.order_id === ids.B).note).toBe(`Debt transferred from Order #${ids.B}`);
        const total = events.reduce((s, e) => s + e.amount, 0);
        expect(total).toBe(1500 + 700 + 560 + 1000 + 300 - 300 + 400 + 100 + 60 + 1000 + 560);
    });

    test('recalculateCustomerLTV: non-cancelled, non-merged, not transferred orders', async () => {
        expect(await db.recalculateCustomerLTV(N)).toEqual({ ltv: 1500 + 1000 + 300 + 400, changes: 1 });
        const [c] = await q('SELECT lifetime_value, lifecycle_stage FROM customers WHERE number = $1', [N]);
        expect(Number(c.lifetime_value)).toBe(3200);
        expect(c.lifecycle_stage).toBe('customer');
        expect(await db.recalculateCustomerLTV(N_EMPTY)).toEqual({ ltv: 0, changes: 1 });
        expect(await db.recalculateCustomerLTV('8801700000000')).toEqual({ ltv: 0, changes: 0 });
    });
});

describe('debt chain', () => {
    test('getMergedPredecessorsRecursive: every merged order that flowed into the master', async () => {
        const rows = await db.getMergedPredecessorsRecursive(ids.C);
        expect(rows.map((r) => r.id).sort()).toEqual([ids.A, ids.B].sort());
        expect(Object.keys(rows[0])).toEqual(['id', 'status', 'items', 'total_amount', 'created_at', 'debt_source_order_id']);
        expect(await db.getMergedPredecessorsRecursive(ids.D)).toEqual([]);
    });

    test('findActiveSuccessiveMaster: follows the chain forward to the order that holds the debt now', async () => {
        const m = await db.findActiveSuccessiveMaster(ids.A);
        expect(m).toEqual({ id: ids.C, status: 'pending', is_debt_transferred: 0, debt_source_order_id: null, total_amount: 1500, amount_paid: 100 });
        expect((await db.findActiveSuccessiveMaster(ids.B)).id).toBe(ids.C);
        expect(await db.findActiveSuccessiveMaster(ids.C)).toBeNull();
        expect(await db.findActiveSuccessiveMaster(999999999)).toBeNull();
    });

    test('getDetailedDebtChain: contributing orders, farthest first, each with its payments', async () => {
        const chain = await db.getDetailedDebtChain(ids.C);
        expect(chain.map((o) => [o.id, o.depth])).toEqual([[ids.A, 2], [ids.B, 1]]);
        expect(chain[0].payments.map((p) => p.amount)).toEqual([60]);
        expect(chain[1].payments).toEqual([]);
        expect(await db.getDetailedDebtChain(ids.D)).toEqual([]);
    });
});

describe('active orders (order picker, B-4.4)', () => {
    test('getActiveOrdersByCustomer: pending, processing and shipped orders, newest first', async () => {
        const N4 = '8801788000976';
        const p = await order({ customer_number: N4, status: 'pending', total_amount: 100, shipping_address: 'A' });
        const s = await order({ customer_number: N4, status: 'shipped', total_amount: 200 });
        await order({ customer_number: N4, status: 'delivered', total_amount: 300 });
        await order({ customer_number: N4, status: 'cancelled', total_amount: 400 });
        const pr = await order({ customer_number: N4, status: 'processing', total_amount: 500 });
        const out = await db.getActiveOrdersByCustomer(N4);
        expect(out.map((o) => o.id)).toEqual([pr, s, p]);
        expect(Object.keys(out[0])).toEqual(['id', 'status', 'total_amount', 'shipping_address', 'created_at']);
        expect(out[2]).toMatchObject({ status: 'pending', total_amount: 100, shipping_address: 'A' });
        expect(await db.getActiveOrdersByCustomer('8801788000975')).toEqual([]);
    });
});
