/**
 * Phase B-3: AI draft orders — items/qty/address from the AI only, catalog pricing on the server,
 * one draft per WhatsApp message, nothing charged or taken from stock until staff confirm.
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { truncateTables, testQuery } = require('../helpers/test-db');
const { createAiDraft, buildDraftItems, draftReplyText, parseQuantity, nameScore } = require('../../core/orders/ai-draft');

const C = '8801744000001';
let operator;
let accountant;
let ilish;
let rui;
let shirt;

const product = async (name, price, stock, variants = []) => (await testQuery(
    'INSERT INTO intelligent_product_catalog (name, price, stock_quantity, variants) VALUES ($1, $2, $3, $4) RETURNING *',
    [name, price, stock, JSON.stringify(variants)])).rows[0];
const order = async (id) => (await testQuery('SELECT * FROM orders WHERE id = $1', [id])).rows[0];
const stockOf = async (id) => Number((await testQuery('SELECT stock_quantity FROM intelligent_product_catalog WHERE id = $1', [id])).rows[0].stock_quantity);
const ledger = async () => (await testQuery(
    'SELECT entry_type, amount FROM customer_ledger_entries WHERE customer_number = $1 ORDER BY id', [C])).rows;

beforeAll(async () => {
    operator = await authedRequest(app, 'operator');
    accountant = await authedRequest(app, 'accountant');
});

beforeEach(async () => {
    await truncateTables(['orders', 'order_payments', 'order_logs', 'customers', 'customer_ledger_entries', 'order_create_keys']);
    await testQuery("DELETE FROM intelligent_product_catalog WHERE name LIKE 'B3 %'");
    ilish = await product('B3 পদ্মার ইলিশ মাছ', '৳1,400', 20);
    rui = await product('B3 কাতলা মাছ', '৳450', 30); // unique name: the seed already has a রুই product
    shirt = await product('B3 Cotton Shirt', '900', 10, [{ name: 'L', stock: 10, price: 950 }]);
});

describe('matching (pure)', () => {
    test('quantities: Bangla digits, kg, grams, pieces', () => {
        expect(parseQuantity('২ কেজি')).toEqual({ amount: 2, unit: 'kg' });
        expect(parseQuantity(1.5, 'kg')).toEqual({ amount: 1.5, unit: 'kg' });
        expect(parseQuantity('500 gm')).toEqual({ amount: 0.5, unit: 'kg' });
        expect(parseQuantity('3')).toEqual({ amount: 3, unit: 'pcs' });
    });

    test('names match across wording; LLM money and hallucinated ids are ignored', () => {
        expect(nameScore('ইলিশ', 'B3 পদ্মার ইলিশ মাছ')).toBeGreaterThan(0.55);
        const catalog = [ilish, rui, shirt];
        const { items, unmatched } = buildDraftItems([
            { name: 'ইলিশ', qty: '২', unit: 'kg', price: 1, total_amount: 5 },
            { name: 'cotton shirt', qty: 2, variant: 'l', product_id: rui.id, discount: 500 }, // id claims rui: ignored
            { name: 'চিংড়ি', qty: 1, unit: 'kg' },
        ], catalog);
        expect(items[0]).toMatchObject({ productId: ilish.id, grossWeightKg: 2, pricePerKg: 0 });
        expect(items[1]).toMatchObject({ id: shirt.id, qty: 2, variant: 'L', price: 0 });
        expect(items[2]).toMatchObject({ productId: null, aiUnmatched: true });
        expect(unmatched).toEqual(['চিংড়ি']);
        expect(JSON.stringify(items)).not.toMatch(/total_amount|discount/);
    });

    test('ambiguous names are not guessed', () => {
        const a = { id: 1, name: 'B3 Rui Fish Small', unit_price: 300 };
        const b = { id: 2, name: 'B3 Rui Fish Large', unit_price: 500 };
        const { items } = buildDraftItems([{ name: 'rui fish', qty: 1 }], [a, b]);
        expect(items[0]).toMatchObject({ aiUnmatched: true });
        expect(items[0].aiCandidates).toEqual(expect.arrayContaining(['B3 Rui Fish Small', 'B3 Rui Fish Large']));
    });
});

describe('drafts', () => {
    const draftFor = (msgId, items) => createAiDraft({
        customerNumber: C, customerName: 'AI Buyer', address: 'Mirpur 2', sourceMessageId: msgId,
        extract: { items, total_amount: 1, discount: 999 },
    });

    test('a draft is priced from the catalog, takes no stock and charges nothing', async () => {
        const d = await draftFor('wa-msg-0001', [{ name: 'কাতলা মাছ', qty: '2', unit: 'কেজি' }, { name: 'Cotton Shirt', qty: 1, variant: 'L' }]);
        const o = await order(d.order.id);
        expect(o).toMatchObject({ status: 'ai_draft', order_source: 'ai', needs_review: false, discount: 0, delivery_charge: 0 });
        expect(Number(o.total_amount)).toBe(900 + 950);
        expect(await stockOf(rui.id)).toBe(30);
        expect(await ledger()).toEqual([]);
    });

    test('one draft per WhatsApp message, even when processed concurrently', async () => {
        const runs = await Promise.all([1, 2, 3].map(() => draftFor('wa-msg-dup', [{ name: 'কাতলা', qty: 1, unit: 'kg' }])));
        expect(new Set(runs.map((r) => r.order.id)).size).toBe(1);
        expect(runs.filter((r) => r.replayed)).toHaveLength(2);
        expect(Number((await testQuery('SELECT count(*) FROM orders WHERE customer_number = $1', [C])).rows[0].count)).toBe(1);
    });

    test('the reply lists what was understood and never states money', async () => {
        const d = await draftFor('wa-msg-0002', [{ name: 'ইলিশ', qty: 1.5, unit: 'kg' }]);
        const text = draftReplyText(d.order);
        expect(text).toContain(`#${d.order.id}`);
        expect(text).toContain('1.5 কেজি');
        expect(text).not.toMatch(/৳|\d+\s*টাকা|total/i);
    });

    test('confirming: stock taken and ledger charged, with the delivery charge staff set', async () => {
        const d = await draftFor('wa-msg-0003', [{ name: 'কাতলা মাছ', qty: 2, unit: 'kg' }]);
        const res = await operator.post(`/api/oms/orders/${d.order.id}/confirm-draft`).send({ delivery_charge: 60 }).expect(200);
        expect(res.body.order.status).toBe('pending');
        expect(Number(res.body.order.total_amount)).toBe(960);
        expect(await stockOf(rui.id)).toBe(28);
        expect((await ledger()).map((e) => [e.entry_type, Number(e.amount)])).toEqual([['order_charge', 960]]);
    });

    test('unmatched items block confirmation until staff price them', async () => {
        const d = await draftFor('wa-msg-0004', [{ name: 'কাতলা', qty: 1, unit: 'kg' }, { name: 'চিংড়ি', qty: 1, unit: 'kg' }]);
        expect((await order(d.order.id)).needs_review).toBe(true);
        const blocked = await operator.post(`/api/oms/orders/${d.order.id}/confirm-draft`).send({}).expect(409);
        expect(blocked.body.code).toBe('needs_review');

        const items = (await order(d.order.id)).items.map((it) => (it.aiUnmatched ? { ...it, pricePerKg: 800 } : it));
        await operator.post(`/api/oms/orders/${d.order.id}/confirm-draft`).send({ items }).expect(200);
        const o = await order(d.order.id);
        expect(o).toMatchObject({ status: 'pending', needs_review: false });
        expect(Number(o.total_amount)).toBe(450 + 800);
    });

    test('a draft cannot skip confirmation; rejecting it charges nothing', async () => {
        const d = await draftFor('wa-msg-0005', [{ name: 'কাতলা', qty: 1, unit: 'kg' }]);
        await operator.patch(`/api/oms/orders/${d.order.id}/status`).send({ status: 'shipped' }).expect(409);
        await operator.patch(`/api/oms/orders/${d.order.id}/status`).send({ status: 'cancelled' }).expect(200);
        expect(await ledger()).toEqual([]);
        expect(await stockOf(rui.id)).toBe(30);
        await operator.post(`/api/oms/orders/${d.order.id}/confirm-draft`).send({}).expect(409);
    });

    test('only staff with orders.manage can confirm', async () => {
        const d = await draftFor('wa-msg-0006', [{ name: 'কাতলা', qty: 1, unit: 'kg' }]);
        await accountant.post(`/api/oms/orders/${d.order.id}/confirm-draft`).send({}).expect(403);
    });
});

describe('AI Brain staff order route', () => {
    test('uses OrderService rules (catalog price, stock, ledger)', async () => {
        const res = await operator.post('/api/ai-brain/orders').send({
            customer_number: C, items: [{ id: shirt.id, name: 'B3 Cotton Shirt', qty: 1, price: 1 }], total_amount: 1, shipping_address: 'Banani',
        }).expect(200);
        expect(Number(res.body.order.total_amount)).toBe(900);
        expect(await stockOf(shirt.id)).toBe(9);
        expect((await ledger()).map((e) => Number(e.amount))).toEqual([900]);
    });
});
