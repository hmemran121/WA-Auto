/**
 * Phase B-1: opening-balance reconcile (read-only) and the append-only history tables.
 * Scenarios are produced through the real routes where possible, so the report is checked against
 * the rules the app applies today.
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { truncateTables, testQuery } = require('../helpers/test-db');
const { pool } = require('../../core/database/db-pg');
const { loadSnapshot, computeReconcile, renderMarkdown, renderCustomersCsv, parseIdList } = require('../../core/ledger/opening-balance');

let api;
const A = '8801711000001';
const B = '8801711000002';
const FISH = '8801711000003';

const reconcile = async (opts) => computeReconcile(await loadSnapshot(pool), opts);
const rowFor = (report, number) => report.customers.find((c) => c.number === number);

const createOmsOrder = async (number, price, address = 'House 1, Road 2, Dhaka') => {
    const res = await api.post('/api/oms/orders').send({
        customer_number: number, customer_name: 'Recon Test', shipping_address: address,
        items: [{ id: 1, name: 'Item', qty: 1, price }], total_amount: price,
    }).expect(200);
    return res.body.order;
};
const setStatus = (id, status) => api.patch(`/api/oms/orders/${id}/status`).send({ status }).expect(200);

beforeAll(async () => { api = await authedRequest(app, 'superadmin'); });

beforeEach(async () => {
    await truncateTables(['customer_ledger_entries', 'stock_movements', 'orders', 'order_payments', 'order_logs', 'customers']);
});

describe('opening balances under today\'s rules', () => {
    // Legacy (pre-B-2) states are inserted directly: the app no longer creates debt chains.
    const legacyOrder = async (number, f) => (await testQuery(
        `INSERT INTO orders (customer_number, status, total_amount, amount_paid, due_added, is_debt_transferred, debt_source_order_id, payment_status, items)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, '[]') RETURNING *`,
        [number, f.status, f.total, f.paid || 0, f.due_added || 0, f.transferred ? 1 : 0, f.successor || null, f.payment_status || 'pending']
    )).rows[0];

    test('delivered unpaid order: debt sits in previous_due and becomes the opening balance', async () => {
        await testQuery("INSERT INTO customers (number, name, previous_due) VALUES ($1, 'Recon', 1000)", [A]);
        await legacyOrder(A, { status: 'delivered', total: 1000 });

        const row = rowFor(await reconcile(), A);
        expect(row).toMatchObject({ profile_due: 1000, open_balance: 0, proposed_opening: 1000, ui_shown: 1000, history_profile: 1000 });
        expect(row.flags).toEqual([]);
    });

    test('legacy chain: debt moved into the newer order is counted once', async () => {
        await testQuery("INSERT INTO customers (number, name, previous_due) VALUES ($1, 'Recon', 0)", [A]);
        const second = await legacyOrder(A, { status: 'pending', total: 1500, due_added: 1000 });
        await legacyOrder(A, { status: 'delivered', total: 1000, transferred: true, successor: second.id });

        const report = await reconcile();
        const row = rowFor(report, A);
        expect(row.profile_due).toBe(0);
        expect(row.open_orders.map((o) => o.id)).toEqual([second.id]);
        expect(row.proposed_opening).toBe(1500);
        expect(report.order_issues.filter((i) => i.code === 'BROKEN_CHAIN')).toEqual([]);
    });

    test('a payment reduces the opening balance and keeps payments consistent', async () => {
        const o = await createOmsOrder(B, 800);
        await api.patch(`/api/oms/orders/${o.id}/payment`).send({ amount: 300, idempotency_key: `recon-${Date.now()}` }).expect(200);

        const report = await reconcile();
        expect(rowFor(report, B)).toMatchObject({ proposed_opening: 500, flags: [] });
    });

    test('legacy fish order with previous due: flagged as possible double count', async () => {
        // pre-B-2 fish route: previous_due = net balance AND the open order keeps that balance
        await testQuery("INSERT INTO customers (number, name, previous_due) VALUES ($1, 'Fish', 1100)", [FISH]);
        await legacyOrder(FISH, { status: 'pending', total: 1300, paid: 200, due_added: 300, payment_status: 'partial' });

        const row = rowFor(await reconcile(), FISH);
        expect(row.profile_due).toBe(row.open_balance);
        expect(row.flags).toEqual(expect.arrayContaining(['DOUBLE_COUNT_SUSPECT', 'PAYMENTS_MISMATCH']));
    });

    test('a debt-transferred order pointing at a missing successor is a broken chain', async () => {
        const o = await createOmsOrder(A, 700);
        await testQuery('UPDATE orders SET is_debt_transferred = 1, debt_source_order_id = 999999 WHERE id = $1', [o.id]);

        const report = await reconcile();
        expect(report.order_issues).toEqual(expect.arrayContaining([expect.objectContaining({ order_id: o.id, code: 'BROKEN_CHAIN' })]));
    });

    test('excluded (test) orders are left out of the totals', async () => {
        const keep = await createOmsOrder(A, 400);
        const drop = await createOmsOrder(B, 900);
        const report = await reconcile({ excludeOrderIds: new Set([drop.id]) });
        expect(rowFor(report, A).proposed_opening).toBe(400);
        expect(rowFor(report, B)).toBeUndefined();
        expect(report.totals.sum_proposed_opening).toBe(400);
        expect(keep.id).toBeDefined();
    });
});

describe('stock snapshot', () => {
    test('opening rows per variant, with negative and mismatch flags', async () => {
        const { rows } = await testQuery(
            `INSERT INTO intelligent_product_catalog (name, stock_quantity, variants) VALUES
             ('Recon plain', 12.5, '[]'), ('Recon variants', 10, $1), ('Recon negative', -2, '[]') RETURNING id, name`,
            [JSON.stringify([{ name: 'Small', stock: 4 }, { name: 'Large', stock: 5 }])]
        );
        try {
            const report = await reconcile();
            const by = (name) => report.stock.find((s) => s.name === name);
            expect(by('Recon plain')).toMatchObject({ flags: [], opening: [{ variant_name: null, quantity: 12.5 }] });
            expect(by('Recon variants').flags).toEqual(['VARIANT_SUM_MISMATCH']);
            expect(by('Recon variants').opening).toEqual([{ variant_name: 'Small', quantity: 4 }, { variant_name: 'Large', quantity: 5 }]);
            expect(by('Recon negative').flags).toEqual(['NEGATIVE_STOCK']);
        } finally {
            await testQuery('DELETE FROM intelligent_product_catalog WHERE id = ANY($1)', [rows.map((r) => r.id)]);
        }
    });
});

describe('read-only guarantee and rendering', () => {
    test('the snapshot runs in a read-only transaction and changes nothing', async () => {
        await createOmsOrder(A, 300);
        const before = (await testQuery('SELECT count(*)::int AS n, max(xmin::text) AS x FROM orders')).rows[0];
        const snap = await loadSnapshot(pool);
        expect(snap.readOnly).toBe(true);
        expect(snap.database).toMatch(/_test$/);
        const after = (await testQuery('SELECT count(*)::int AS n, max(xmin::text) AS x FROM orders')).rows[0];
        expect(after).toEqual(before);
    });

    test('markdown masks phone numbers; CSV keeps them', async () => {
        const o = await createOmsOrder(A, 650);
        await setStatus(o.id, 'delivered');
        const report = await reconcile();
        const md = renderMarkdown(report, { database: 'wa_auto_test' });
        expect(md).toContain('Σ proposed opening balances');
        expect(md).not.toContain(A);
        expect(md).toContain('88017…001');
        expect(renderCustomersCsv(report)).toContain(A);
    });

    test('parseIdList expands ranges', () => {
        expect([...parseIdList('5,7-9')]).toEqual([5, 7, 8, 9]);
        expect(() => parseIdList('x')).toThrow();
    });
});

describe('append-only history tables', () => {
    test('ledger rows cannot be updated or deleted; corrections need a reason', async () => {
        const { rows } = await testQuery(
            "INSERT INTO customer_ledger_entries (customer_number, entry_type, amount, source_key) VALUES ($1, 'opening_balance', 500, 'opening:test') RETURNING id", [A]
        );
        await expect(testQuery('UPDATE customer_ledger_entries SET amount = 1 WHERE id = $1', [rows[0].id])).rejects.toThrow(/append-only/);
        await expect(testQuery('DELETE FROM customer_ledger_entries WHERE id = $1', [rows[0].id])).rejects.toThrow(/append-only/);
        await expect(testQuery(
            "INSERT INTO customer_ledger_entries (customer_number, entry_type, amount) VALUES ($1, 'manual_adjustment', -50)", [A]
        )).rejects.toThrow(/customer_ledger_reason_chk/);
        await expect(testQuery(
            "INSERT INTO customer_ledger_entries (customer_number, entry_type, amount, source_key) VALUES ($1, 'opening_balance', 1, 'opening:test')", [A]
        )).rejects.toThrow(/customer_ledger_source_key_uniq/);
        const bal = await testQuery('SELECT balance FROM customer_ledger_balances WHERE customer_number = $1', [A]);
        expect(Number(bal.rows[0].balance)).toBe(500);
    });

    test('stock movements are append-only and sum into stock_levels', async () => {
        await testQuery(
            `INSERT INTO stock_movements (product_id, movement_type, quantity, source_key) VALUES
             (42, 'opening', 10, 'opening:42'), (42, 'order_deduct', -2.5, 'order:1:42')`
        );
        await expect(testQuery("UPDATE stock_movements SET quantity = 0 WHERE source_key = 'opening:42'")).rejects.toThrow(/append-only/);
        await expect(testQuery("INSERT INTO stock_movements (product_id, movement_type, quantity) VALUES (42, 'manual_adjustment', -1)")).rejects.toThrow(/stock_movement_reason_chk/);
        const lvl = await testQuery('SELECT quantity FROM stock_levels WHERE product_id = 42');
        expect(Number(lvl.rows[0].quantity)).toBe(7.5);
    });
});
