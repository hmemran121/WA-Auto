/**
 * Phase B-2: unified OrderService (OMS + fish), server pricing, labelled stock, ledger memo/timeline.
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { truncateTables, testQuery } = require('../helpers/test-db');
const { formatMemo } = require('../../core/orders/memo');

const C = '8801733000001';
const ADDR = 'Road 7, Uttara';
let manager;
let operator;
let fishItem;   // product priced per kg
let unitItem;   // product priced per unit, with variants

const product = async (fields) => (await testQuery(
    `INSERT INTO intelligent_product_catalog (name, price, sale_price, unit_price, stock_quantity, variants)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
    [fields.name, fields.price ?? null, fields.sale_price ?? null, fields.unit_price ?? null, fields.stock ?? 0, JSON.stringify(fields.variants || [])]
)).rows[0];
const stockOf = async (id) => Number((await testQuery('SELECT stock_quantity FROM intelligent_product_catalog WHERE id = $1', [id])).rows[0].stock_quantity);
const moves = async (id) => (await testQuery(
    'SELECT movement_type, variant_name, quantity, order_id FROM stock_movements WHERE product_id = $1 ORDER BY id', [id])).rows;
const balance = async () => Number((await testQuery(
    'SELECT coalesce(sum(amount), 0) AS b FROM customer_ledger_entries WHERE customer_number = $1', [C])).rows[0].b);
const omsOrder = (api, items, extra = {}) => api.post('/api/oms/orders').send({
    customer_number: C, customer_name: 'B2 Test', shipping_address: ADDR, items, ...extra,
});

beforeAll(async () => {
    manager = await authedRequest(app, 'manager');
    operator = await authedRequest(app, 'operator');
});

beforeEach(async () => {
    await truncateTables(['orders', 'order_payments', 'order_logs', 'customers', 'customer_ledger_entries', 'order_create_keys']);
    fishItem = await product({ name: 'B2 Rui', price: '৳500', stock: 50 });
    unitItem = await product({ name: 'B2 Shirt', price: '1,200 Tk', stock: 10, variants: [{ name: 'M', stock: 6, price: 1250 }, { name: 'L', stock: 4 }] });
});

describe('unit_price (numeric) next to the scraper price strings', () => {
    test('derived from plain price strings, NULL for ranges, follows price changes unless set explicitly', async () => {
        expect(Number(fishItem.unit_price)).toBe(500);
        expect(Number(unitItem.unit_price)).toBe(1200);
        expect(fishItem.price).toBe('৳500'); // display string untouched
        const range = await product({ name: 'B2 Range', price: '500-700' });
        expect(range.unit_price).toBeNull();
        const sale = await product({ name: 'B2 Sale', price: '900', sale_price: '৳850' });
        expect(Number(sale.unit_price)).toBe(850);

        await testQuery("UPDATE intelligent_product_catalog SET price = '৳550' WHERE id = $1", [fishItem.id]);
        expect(Number((await testQuery('SELECT unit_price FROM intelligent_product_catalog WHERE id = $1', [fishItem.id])).rows[0].unit_price)).toBe(550);
        await testQuery("UPDATE intelligent_product_catalog SET price = '৳600', unit_price = 580 WHERE id = $1", [fishItem.id]);
        expect(Number((await testQuery('SELECT unit_price FROM intelligent_product_catalog WHERE id = $1', [fishItem.id])).rows[0].unit_price)).toBe(580);
    });
});

describe('server-side pricing', () => {
    test('operators get the catalog price; managers may override (logged); custom items keep their price', async () => {
        const op = await omsOrder(operator, [{ id: unitItem.id, name: 'B2 Shirt', qty: 2, price: 1 }]).expect(200);
        const opItem = op.body.order.items[0];
        expect(opItem).toMatchObject({ price: 1200, lineTotal: 2400, priceSource: 'catalog' });
        expect(Number(op.body.order.total_amount)).toBe(2400);

        const var_ = await omsOrder(operator, [{ id: unitItem.id, name: 'B2 Shirt', variant: 'M', qty: 1, price: 5 }]).expect(200);
        expect(var_.body.order.items[1]).toMatchObject({ price: 1250, priceSource: 'catalog' }); // variant price wins

        await testQuery("UPDATE orders SET status = 'delivered', shipping_address = 'x' WHERE customer_number = $1", [C]);
        const mg = await omsOrder(manager, [{ id: unitItem.id, name: 'B2 Shirt', qty: 1, price: 1000 }, { name: 'Gift wrap', qty: 1, price: 50 }]).expect(200);
        expect(mg.body.order.items.map((i) => [i.price, i.priceSource])).toEqual([[1000, 'override'], [50, 'client']]);
        const logs = (await testQuery("SELECT note FROM order_logs WHERE order_id = $1 AND action = 'price_override'", [mg.body.order.id])).rows;
        expect(logs[0].note).toMatch(/catalog ৳1200/);
    });

    test('the operator discount cap still applies', async () => {
        const res = await omsOrder(operator, [{ id: unitItem.id, qty: 1 }], { discount: 200 }).expect(403);
        expect(res.body.code).toBe('DISCOUNT_LIMIT');
    });

    test('a retried create with the same idempotency_key returns the first order', async () => {
        const a = await omsOrder(operator, [{ name: 'Custom', qty: 1, price: 300 }], { idempotency_key: 'create-key-0001' }).expect(200);
        const b = await omsOrder(operator, [{ name: 'Custom', qty: 1, price: 300 }], { idempotency_key: 'create-key-0001' }).expect(200);
        expect(b.body.replayed).toBe(true);
        expect(b.body.order.id).toBe(a.body.order.id);
        expect(await balance()).toBe(300);
    });

    test('creating an order never writes customers.previous_due', async () => {
        await testQuery("INSERT INTO customers (number, name, previous_due) VALUES ($1, 'x', 77)", [C]);
        await omsOrder(operator, [{ name: 'Custom', qty: 1, price: 300 }]).expect(200);
        expect(Number((await testQuery('SELECT previous_due FROM customers WHERE number = $1', [C])).rows[0].previous_due)).toBe(77);
    });
});

describe('labelled stock movements', () => {
    test('unit order: deduct on create (variant-aware), return on cancel, deduct again on re-activation', async () => {
        const res = await omsOrder(operator, [{ id: unitItem.id, name: 'B2 Shirt', variant: 'M', qty: 2 }]).expect(200);
        const id = res.body.order.id;
        expect(await stockOf(unitItem.id)).toBe(8);
        await manager.patch(`/api/oms/orders/${id}/status`).send({ status: 'cancelled' }).expect(200);
        await manager.patch(`/api/oms/orders/${id}/status`).send({ status: 'pending' }).expect(200);

        const m = (await moves(unitItem.id)).filter((x) => x.movement_type !== 'catalog_sync');
        expect(m.map((x) => [x.movement_type, x.variant_name, Number(x.quantity), x.order_id])).toEqual([
            ['order_deduct', 'M', -2, id], ['order_return', 'M', 2, id], ['order_deduct', 'M', -2, id],
        ]);
        expect(await balance()).toBe(2500);
    });

    test('fish: gross weight taken at confirmation, actual weight at manifest is a weight_adjustment (stock + ledger)', async () => {
        const res = await operator.post('/api/v1/fish/orders/create').send({
            customerNumber: C, customerName: 'মাছ ক্রেতা', shippingAddress: ADDR,
            items: [{ productId: fishItem.id, name: 'রুই', grossWeightKg: 2, pricePerKg: 999, cutStyle: 'steaks' }],
            packagingCharge: 100, amountPaid: 300, previousDue: 12345,
        }).expect(200);
        const { order, calculation, memoText } = res.body.data;
        expect(order.items[0]).toMatchObject({ pricePerKg: 500, lineTotal: 1000, stockQty: 2 });
        expect(Number(order.packaging_charge)).toBe(100);
        expect(calculation).toMatchObject({ currentOrderTotal: 1100, previousDue: 0, amountPaid: 300, netBalance: 800 });
        expect(memoText).toContain('আজকের অর্ডারের মোট: ৳1,100');
        expect(await stockOf(fishItem.id)).toBe(48);

        const items = order.items.map((it) => ({ ...it, actualWeightKg: 1.8 }));
        const man = await operator.patch(`/api/oms/orders/${order.id}/manifest`).send({ items }).expect(200);
        expect(man.body.weighed).toBe(true);
        expect(Number(man.body.order.total_amount)).toBe(1000); // 1.8 kg × 500 + 100 packaging
        expect(await stockOf(fishItem.id)).toBe(48.2);

        const m = (await moves(fishItem.id)).filter((x) => x.movement_type !== 'catalog_sync');
        expect(m.map((x) => [x.movement_type, Number(x.quantity)])).toEqual([['order_deduct', -2], ['weight_adjustment', 0.2]]);
        const ledger = (await testQuery(
            'SELECT entry_type, amount FROM customer_ledger_entries WHERE order_id = $1 ORDER BY id', [order.id])).rows;
        expect(ledger.map((e) => [e.entry_type, Number(e.amount)])).toEqual([['order_charge', 1100], ['payment', -300], ['weight_adjustment', -100]]);
        expect(await balance()).toBe(700);
    });

    test('procurement is recorded as a purchase movement', async () => {
        await manager.post('/api/ai-brain/procurements').send({
            product_id: fishItem.id, quantity: 12.5, purchase_price: 380, supplier: 'B2 Ghat',
        }).expect(200);
        expect(await stockOf(fishItem.id)).toBe(62.5);
        const m = (await moves(fishItem.id)).filter((x) => x.movement_type !== 'catalog_sync');
        expect(m.map((x) => [x.movement_type, Number(x.quantity)])).toEqual([['purchase', 12.5]]);
        // the label does not leak into later, unrelated changes
        await testQuery('UPDATE intelligent_product_catalog SET stock_quantity = 60 WHERE id = $1', [fishItem.id]);
        expect((await moves(fishItem.id)).pop().movement_type).toBe('catalog_sync');
    });

    test('operators cannot raise prices at manifest; items keep the price they were sold at', async () => {
        const res = await omsOrder(operator, [{ id: unitItem.id, name: 'B2 Shirt', qty: 1 }]).expect(200);
        const it = res.body.order.items[0];
        await testQuery("UPDATE intelligent_product_catalog SET unit_price = 2000 WHERE id = $1", [unitItem.id]);
        const man = await operator.patch(`/api/oms/orders/${res.body.order.id}/manifest`).send({ items: [{ ...it, qty: 2, price: 99999 }] }).expect(200);
        expect(man.body.order.items[0]).toMatchObject({ price: 1200, qty: 2 });
        expect(Number(man.body.order.total_amount)).toBe(2400);
    });
});

describe('memo and timeline from the ledger', () => {
    test('memo: today total + previous due − paid = total due', async () => {
        const first = await omsOrder(operator, [{ name: 'Old', qty: 1, price: 400 }]).expect(200);
        await manager.patch(`/api/oms/orders/${first.body.order.id}/status`).send({ status: 'delivered' }).expect(200);
        const second = await omsOrder(operator, [{ name: 'New', qty: 2, price: 150 }], { shipping_address: 'Other road', amount_paid: 100 }).expect(200);

        const memo = await operator.get(`/api/oms/orders/${second.body.order.id}/memo`).expect(200);
        expect(memo.body).toMatchObject({ todayTotal: 300, previousBalance: 400, paid: 100, balance: 600 });
        expect(memo.body.memo).toContain('আজকের অর্ডারের মোট: ৳300');
        expect(memo.body.memo).toContain('পূর্বের বকেয়া: + ৳400');
        expect(memo.body.memo).toContain('পরিশোধ করেছেন: − ৳100');
        expect(memo.body.memo).toContain('সর্বমোট বকেয়া: ৳600');
    });

    test('memo wording for credit and settled balances', () => {
        const order = { id: 9, items: [{ name: 'X', qty: 1, price: 100, lineTotal: 100 }], delivery_charge: 0, discount: 0 };
        expect(formatMemo({ order, previousBalance: -250, paidOnOrder: 0, balanceNow: -150 }).text)
            .toMatch(/আগের অগ্রিম জমা: − ৳250[\s\S]*অগ্রিম জমা আছে: ৳150/);
        expect(formatMemo({ order, previousBalance: 0, paidOnOrder: 100, balanceNow: 0 }).text).toContain('কোনো বকেয়া নেই');
    });

    test('financial timeline comes from the ledger with a running balance', async () => {
        const o = await omsOrder(operator, [{ name: 'T', qty: 1, price: 500 }]).expect(200);
        await manager.patch(`/api/oms/orders/${o.body.order.id}/payment`).send({ amount: 200, idempotency_key: 'tl-key-00001' }).expect(200);

        const res = await manager.get(`/api/contacts/financial-ledger/${C}`).expect(200);
        expect(res.body.ledger.map((e) => [e.type, e.amount, e.balance_after])).toEqual([['PAYMENT', 200, 300], ['BILLING', 500, 500]]);
        const dna = await manager.get(`/api/contacts/financial-dna/${C}`).expect(200);
        expect(dna.body.dna.totalDue).toBe(300);
    });
});
