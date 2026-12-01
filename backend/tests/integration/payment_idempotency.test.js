/**
 * Phase A-8: payment idempotency and honest corrections, through the real route + access gate.
 *  - a repeated / double-submitted request with one idempotency_key records exactly one payment
 *  - concurrent payments on one order never lose an update (row lock)
 *  - lowering a payment needs ledger.adjust + reason and leaves an adjustment row (no silent overwrite)
 *  - linked payment on the debt-chain head, customer previous_due on delivered orders
 */
'use strict';

const app = require('../../server');
const { authedRequest, ensureUser } = require('../helpers/auth');
const { truncateTables, testQuery } = require('../helpers/test-db');

const CUSTOMER = '8801712000888';
let manager;
let accountant;
let operator;

const createOrder = async (fields = {}) => {
    const f = { total_amount: 1000, amount_paid: 0, payment_status: 'pending', status: 'pending', ...fields };
    const { rows } = await testQuery(
        `INSERT INTO orders (customer_number, items, total_amount, amount_paid, payment_status, status, is_debt_transferred, debt_source_order_id)
         VALUES ($1, '[]', $2, $3, $4, $5, $6, $7) RETURNING *`,
        [CUSTOMER, f.total_amount, f.amount_paid, f.payment_status, f.status, f.is_debt_transferred || 0, f.debt_source_order_id || null]
    );
    return rows[0];
};
const orderRow = async (id) => (await testQuery('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const paymentsOf = async (id) => (await testQuery('SELECT * FROM order_payments WHERE order_id = $1 ORDER BY id', [id])).rows;
const key = (tag) => `test-${tag}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
const pay = (api, id, body) => api.patch(`/api/oms/orders/${id}/payment`).send(body);

beforeAll(async () => {
    manager = await authedRequest(app, 'manager');
    accountant = await authedRequest(app, 'accountant');
    operator = await authedRequest(app, 'operator');
});

beforeEach(async () => {
    await truncateTables(['orders', 'order_payments', 'order_logs']);
    await testQuery('DELETE FROM customers WHERE number = $1', [CUSTOMER]);
});


describe('recording payments', () => {
    test('records the amount received, attributed to the user', async () => {
        const order = await createOrder();
        const res = await pay(accountant, order.id, { amount: 300, method: 'bkash', idempotency_key: key('a') }).expect(200);

        expect(res.body).toMatchObject({ success: true, result: 'recorded', order: { amount_paid: 300, payment_status: 'partial' } });
        const rows = await paymentsOf(order.id);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ amount: 300, method: 'bkash', kind: 'payment' });
        expect(rows[0].created_by).toBe((await ensureUser('accountant')).id);
        expect((await orderRow(order.id)).amount_paid).toBe(300);
    });

    test('a replayed request with the same key records nothing new', async () => {
        const order = await createOrder();
        const k = key('replay');
        await pay(accountant, order.id, { amount: 300, idempotency_key: k }).expect(200);
        const again = await pay(accountant, order.id, { amount: 300, idempotency_key: k }).expect(200);

        expect(again.body).toMatchObject({ result: 'replayed', replayed: true });
        expect(await paymentsOf(order.id)).toHaveLength(1);
        expect((await orderRow(order.id)).amount_paid).toBe(300);
    });

    test('double-submit: 5 concurrent identical requests record one payment', async () => {
        const order = await createOrder();
        const k = key('double');
        const results = await Promise.all(Array.from({ length: 5 }, () => pay(accountant, order.id, { amount: 250, idempotency_key: k })));

        expect(results.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
        expect(results.filter((r) => r.body.result === 'recorded')).toHaveLength(1);
        expect(await paymentsOf(order.id)).toHaveLength(1);
        expect((await orderRow(order.id)).amount_paid).toBe(250);
    });

    test('concurrent distinct payments are all applied (no lost update)', async () => {
        const order = await createOrder();
        await Promise.all(Array.from({ length: 8 }, (_, i) => pay(accountant, order.id, { amount: 50, idempotency_key: key(`c${i}`) }).expect(200)));

        expect(await paymentsOf(order.id)).toHaveLength(8);
        const row = await orderRow(order.id);
        expect(row.amount_paid).toBe(400);
        expect(row.payment_status).toBe('partial');
    });

    test('the same key for a different amount or order is rejected (409)', async () => {
        const a = await createOrder();
        const b = await createOrder();
        const k = key('reuse');
        await pay(accountant, a.id, { amount: 100, idempotency_key: k }).expect(200);

        await pay(accountant, a.id, { amount: 999, idempotency_key: k }).expect(409);
        await pay(accountant, b.id, { amount: 100, idempotency_key: k }).expect(409);
        expect((await orderRow(b.id)).amount_paid).toBe(0);
    });

    test('paying the full total marks the order paid', async () => {
        const order = await createOrder({ total_amount: 500 });
        const res = await pay(accountant, order.id, { amount: 500, idempotency_key: key('full') }).expect(200);
        expect(res.body.order.payment_status).toBe('paid');
    });

    test('rejects invalid input', async () => {
        const order = await createOrder();
        await pay(accountant, order.id, {}).expect(400);
        await pay(accountant, order.id, { amount: 'abc' }).expect(400);
        await pay(accountant, order.id, { amount: 10, method: 'crypto' }).expect(400);
        await pay(accountant, order.id, { amount: 10, idempotency_key: 'x' }).expect(400);
        await pay(accountant, 999999, { amount: 10 }).expect(404);
        expect(await paymentsOf(order.id)).toHaveLength(0);
    });

    test('operators cannot record payments', async () => {
        const order = await createOrder();
        await pay(operator, order.id, { amount: 100 }).expect(403);
    });
});

describe('legacy absolute amount_paid', () => {
    test('concurrent double-submit of the same new total records the difference once', async () => {
        const order = await createOrder({ amount_paid: 100, payment_status: 'partial' });
        await Promise.all([1, 2, 3].map(() => pay(accountant, order.id, { amount_paid: 400 }).expect(200)));

        const rows = await paymentsOf(order.id);
        expect(rows).toHaveLength(1);
        expect(rows[0].amount).toBe(300);
        expect((await orderRow(order.id)).amount_paid).toBe(400);
    });

    test('a stale lower total no longer silently overwrites amount_paid', async () => {
        const order = await createOrder({ amount_paid: 300, payment_status: 'partial' });
        await pay(accountant, order.id, { amount_paid: 200 }).expect(403);
        // The legacy /api/ai-brain alias used to overwrite amount_paid directly
        await accountant.patch(`/api/ai-brain/orders/${order.id}/payment`).send({ amount_paid: 0, payment_status: 'pending' }).expect(403);

        expect((await orderRow(order.id)).amount_paid).toBe(300);
        expect(await paymentsOf(order.id)).toHaveLength(0);
    });
});

describe('corrections (ledger.adjust)', () => {
    test('need a reason, then leave a negative adjustment row', async () => {
        const order = await createOrder({ total_amount: 500, amount_paid: 500, payment_status: 'paid' });
        await pay(manager, order.id, { amount: -200 }).expect(400);

        const res = await pay(manager, order.id, { amount: -200, reason: 'Entered twice by mistake', idempotency_key: key('adj') }).expect(200);
        expect(res.body.order).toMatchObject({ amount_paid: 300, payment_status: 'partial' });

        const [row] = await paymentsOf(order.id);
        expect(row).toMatchObject({ amount: -200, kind: 'adjustment', method: 'adjustment', reason: 'Entered twice by mistake' });
        expect(row.created_by).toBe((await ensureUser('manager')).id);
        const logs = (await testQuery("SELECT * FROM order_logs WHERE order_id = $1 AND action = 'payment_adjustment'", [order.id])).rows;
        expect(logs).toHaveLength(1);
    });

    test('accountants cannot lower payments', async () => {
        const order = await createOrder({ amount_paid: 500 });
        await pay(accountant, order.id, { amount: -100, reason: 'oops' }).expect(403);
        expect((await orderRow(order.id)).amount_paid).toBe(500);
    });

    test('cannot go below zero', async () => {
        const order = await createOrder({ amount_paid: 100 });
        await pay(manager, order.id, { amount: -150, reason: 'refund' }).expect(400);
        expect((await orderRow(order.id)).amount_paid).toBe(100);
    });

    test('the database refuses an adjustment row without a reason', async () => {
        const order = await createOrder();
        await expect(testQuery(
            "INSERT INTO order_payments (order_id, amount, method, kind) VALUES ($1, -10, 'adjustment', 'adjustment')", [order.id]
        )).rejects.toThrow(/order_payments_adjustment_reason_chk/);
    });
});

describe('side effects', () => {
    test('a payment on a transferred order is mirrored on the debt-chain head', async () => {
        const head = await createOrder({ total_amount: 2000 });
        const pred = await createOrder({ total_amount: 1000, is_debt_transferred: 1, debt_source_order_id: head.id });

        const res = await pay(accountant, pred.id, { amount: 400, idempotency_key: key('chain') }).expect(200);
        expect(res.body.headId).toBe(head.id);

        const headRows = await paymentsOf(head.id);
        expect(headRows).toHaveLength(1);
        expect(headRows[0]).toMatchObject({ amount: 400, kind: 'linked', idempotency_key: null });
        expect((await orderRow(head.id)).amount_paid).toBe(400);
    });

    test('a payment on a delivered order reduces the ledger balance (previous_due is not written)', async () => {
        await testQuery('INSERT INTO customers (number, previous_due) VALUES ($1, 700)', [CUSTOMER]);
        const order = await createOrder({ status: 'delivered' }); // the ledger charges its 1000
        const sum = async () => Number((await testQuery(
            'SELECT coalesce(sum(amount), 0) AS b FROM customer_ledger_entries WHERE customer_number = $1', [CUSTOMER])).rows[0].b);
        const before = await sum();

        await pay(accountant, order.id, { amount: 300, idempotency_key: key('due') }).expect(200);
        expect(await sum()).toBe(before - 300);
        const { rows } = await testQuery('SELECT previous_due FROM customers WHERE number = $1', [CUSTOMER]);
        expect(rows[0].previous_due).toBe(700);
    });
});
