/**
 * Phase B-1b: ledger + stock posting through the real routes (triggers), and the cutover.
 * Each test starts from a fresh cutover, so balances are exactly what the test did.
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { truncateTables, testQuery } = require('../helpers/test-db');
const { pool } = require('../../core/database/db-pg');
const { performCutover, CutoverError } = require('../../core/ledger/cutover');

let api;
const C1 = '8801722000001';
const C2 = '8801722000002';
const ADDR = 'House 9, Road 4, Dhanmondi';

const cutover = async (opts) => {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const out = await performCutover(client, opts);
        await client.query('COMMIT');
        return out;
    } catch (e) {
        await client.query('ROLLBACK');
        throw e;
    } finally {
        client.release();
    }
};
const resetLedger = async () => {
    await truncateTables(['customer_ledger_entries', 'stock_movements', 'orders', 'order_payments', 'order_logs', 'customers']);
    await testQuery('DELETE FROM ledger_state');
};
const balance = async (number) => Number((await testQuery(
    'SELECT coalesce(sum(amount), 0) AS b FROM customer_ledger_entries WHERE customer_number = $1', [number])).rows[0].b);
const entries = async (number) => (await testQuery(
    'SELECT entry_type, amount, order_id, payment_id, reason FROM customer_ledger_entries WHERE customer_number = $1 ORDER BY id', [number])).rows;
const stockDrift = async () => (await testQuery(`
    SELECT c.id, m.variant_name, m.quantity AS catalog, coalesce(s.quantity, 0) AS ledger
      FROM intelligent_product_catalog c
      CROSS JOIN LATERAL product_stock_map(c.stock_quantity, c.variants) m
      LEFT JOIN stock_levels s ON s.product_id = c.id AND s.variant_name IS NOT DISTINCT FROM m.variant_name
     WHERE m.quantity <> coalesce(s.quantity, 0)`)).rows;

const createOrder = async (number, items, extra = {}) => {
    const total = items.reduce((s, i) => s + i.price * (i.qty || 1), 0);
    const res = await api.post('/api/oms/orders').send({
        customer_number: number, customer_name: 'Ledger Test', shipping_address: ADDR, items, total_amount: total, ...extra,
    }).expect(200);
    return res.body.order;
};
const setStatus = (id, status, body = {}) => api.patch(`/api/oms/orders/${id}/status`).send({ status, ...body }).expect(200);
const pay = (id, amount, key) => api.patch(`/api/oms/orders/${id}/payment`).send({ amount, idempotency_key: key || `lp-${id}-${amount}-${Date.now()}` }).expect(200);

beforeAll(async () => { api = await authedRequest(app, 'superadmin'); });
beforeEach(async () => { await resetLedger(); await cutover(); });

describe('customer ledger', () => {
    test('order creation charges its own amount; payment credits; delivery moves nothing', async () => {
        const o = await createOrder(C1, [{ id: 1, name: 'A', qty: 2, price: 400 }], { delivery_charge: 60 });
        expect(await entries(C1)).toEqual([expect.objectContaining({ entry_type: 'order_charge', amount: 860, order_id: o.id })]);

        await pay(o.id, 300);
        expect(await balance(C1)).toBe(560);

        await setStatus(o.id, 'delivered');
        expect(await balance(C1)).toBe(560);
        expect((await entries(C1)).map((e) => e.entry_type)).toEqual(['order_charge', 'payment']);
    });

    test('a replayed payment request does not credit twice', async () => {
        const o = await createOrder(C1, [{ id: 1, name: 'A', qty: 1, price: 1000 }]);
        await pay(o.id, 250, 'same-key-123456');
        await pay(o.id, 250, 'same-key-123456');
        expect(await balance(C1)).toBe(750);
    });

    test('cancelling reverses the order charge (payments stay as credit)', async () => {
        const o = await createOrder(C1, [{ id: 1, name: 'A', qty: 1, price: 700 }]);
        await pay(o.id, 200);
        await setStatus(o.id, 'cancelled');
        expect((await entries(C1)).map((e) => [e.entry_type, e.amount])).toEqual([['order_charge', 700], ['payment', -200], ['order_reversal', -700]]);
        expect(await balance(C1)).toBe(-200);
    });

    test('carried debt is never charged twice (delivered unpaid order, then a new order)', async () => {
        const first = await createOrder(C1, [{ id: 1, name: 'A', qty: 1, price: 1000 }]);
        await setStatus(first.id, 'delivered');
        const second = await createOrder(C1, [{ id: 1, name: 'B', qty: 1, price: 500 }], { shipping_address: 'Other address, Mirpur' });

        const secondRow = (await testQuery('SELECT total_amount, due_added FROM orders WHERE id = $1', [second.id])).rows[0];
        expect(Number(secondRow.due_added)).toBe(1000); // legacy chain still carries it on the order...
        expect(await balance(C1)).toBe(1500);           // ...but the ledger counts it once
    });

    test('smart merge moves the charge to the new order instead of doubling it', async () => {
        const a = await createOrder(C2, [{ id: 1, name: 'A', qty: 1, price: 300 }]);
        const b = await createOrder(C2, [{ id: 2, name: 'B', qty: 1, price: 200 }]);
        expect((await testQuery('SELECT status FROM orders WHERE id = $1', [a.id])).rows[0].status).toBe('merged');
        expect(await balance(C2)).toBe(500);
        const byOrder = await entries(C2);
        expect(byOrder.filter((e) => e.order_id === a.id).map((e) => e.amount)).toEqual([300, -300]);
        expect(byOrder.filter((e) => e.order_id === b.id).map((e) => e.amount)).toEqual([500]);
    });

    test('fish order: client previousDue is ignored, the down payment is a real credit', async () => {
        const res = await api.post('/api/v1/fish/orders/create').send({
            customerNumber: C1, customerName: 'Fish', shippingAddress: 'Mirpur 10',
            items: [{ name: 'Rui', grossWeightKg: 2, pricePerKg: 500, cutStyle: 'whole' }],
            previousDue: 300, amountPaid: 200,
        }).expect(200);
        const { order, calculation } = res.body.data;
        const own = calculation.grandTotal - calculation.previousDue;

        expect((await entries(C1)).map((e) => [e.entry_type, e.amount])).toEqual([['order_charge', own], ['payment', -200]]);
        const payments = (await testQuery('SELECT amount, kind FROM order_payments WHERE order_id = $1', [order.id])).rows;
        expect(payments).toEqual([{ amount: 200, kind: 'payment' }]);
    });

    test('a payment correction posts a payment_adjustment with its reason', async () => {
        const o = await createOrder(C1, [{ id: 1, name: 'A', qty: 1, price: 900 }]);
        await pay(o.id, 400);
        await api.patch(`/api/oms/orders/${o.id}/payment`).send({ amount: -100, reason: 'typed 400 instead of 300', idempotency_key: 'adj-key-123456' }).expect(200);
        const last = (await entries(C1)).pop();
        expect(last).toMatchObject({ entry_type: 'payment_adjustment', amount: 100, reason: 'typed 400 instead of 300' });
        expect(await balance(C1)).toBe(600);
    });

    test('customer list and fish dues read the ledger', async () => {
        const o = await createOrder(C1, [{ id: 1, name: 'A', qty: 1, price: 1200 }]);
        await pay(o.id, 200);
        await testQuery('UPDATE customers SET previous_due = 99999 WHERE number = $1', [C1]); // legacy field is ignored now

        const list = await api.get('/api/customers').expect(200);
        const listed = list.body.find((c) => c.number === C1);
        expect(listed).toBeDefined();
        expect(listed.previous_due).toBe(1000);
        const dues = await api.get('/api/v1/fish/dues?minDue=1').expect(200);
        expect(Number(dues.body.data.customers.find((c) => c.number === C1).previous_due)).toBe(1000);
    });
});

describe('stock movements', () => {
    test('every catalog stock change is recorded and the history always sums to the catalog', async () => {
        const { rows } = await testQuery(
            "INSERT INTO intelligent_product_catalog (name, stock_quantity, variants) VALUES ('LP stock', 20, '[]') RETURNING id"
        );
        const pid = rows[0].id;
        await createOrder(C1, [{ id: pid, name: 'LP stock', qty: 3, price: 100 }]);
        await testQuery(
            "UPDATE intelligent_product_catalog SET variants = $2, stock_quantity = 9 WHERE id = $1",
            [pid, JSON.stringify([{ name: 'S', stock: 4 }, { name: 'L', stock: 5 }])]
        );
        await testQuery('DELETE FROM intelligent_product_catalog WHERE id = $1', [pid]);

        expect(await stockDrift()).toEqual([]);
        const moves = (await testQuery('SELECT movement_type, variant_name, quantity FROM stock_movements WHERE product_id = $1 ORDER BY id', [pid])).rows;
        expect(moves[0]).toMatchObject({ movement_type: 'catalog_sync', quantity: 20 });
        expect(moves.reduce((s, m) => s + Number(m.quantity), 0)).toBe(0);
    });
});

describe('cutover', () => {
    test('posts signed-off openings once, after cleanup, and later changes post only the difference', async () => {
        await resetLedger(); // legacy state, ledger not live
        await testQuery("INSERT INTO customers (number, name, previous_due) VALUES ($1, 'Old', 400), ($2, 'Fixture', 1920)", [C1, C2]);
        const { rows: [open] } = await testQuery(
            `INSERT INTO orders (customer_number, status, total_amount, amount_paid, due_added, items, shipping_address)
             VALUES ($1, 'pending', 900, 100, 150, '[]', $2) RETURNING id`, [C1, ADDR]);
        const { rows: [junk] } = await testQuery(
            "INSERT INTO orders (customer_number, status, total_amount, items) VALUES ($1, 'pending', 5000, '[]') RETURNING id", [C2]);
        expect(await entries(C1)).toEqual([]); // nothing posts before cutover

        const { summary } = await cutover({ deleteOrderIds: [junk.id], zeroDueFor: [C2] });
        expect(summary.customers_with_opening).toBe(1);
        expect(await entries(C1)).toEqual([expect.objectContaining({ entry_type: 'opening_balance', amount: 1200 })]); // 400 + (900-100)
        expect(await balance(C2)).toBe(0);
        expect((await testQuery('SELECT ledger_baseline FROM orders WHERE id = $1', [open.id])).rows[0].ledger_baseline).toBe(750);

        await pay(open.id, 200);
        expect(await balance(C1)).toBe(1000);
        await setStatus(open.id, 'cancelled');   // reverses only the order's own part; old carried debt stays owed
        expect(await balance(C1)).toBe(250);

        await expect(cutover()).rejects.toBeInstanceOf(CutoverError);
    });
});
