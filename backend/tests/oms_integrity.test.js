
process.env.NODE_ENV = 'test';
const request = require('supertest');
const app = require('../server');
const { authedRequest } = require('./helpers/auth');
const db = require('../db');
const { truncateTables, testQuery } = require('./helpers/test-db');
const { parseJson } = require('../utils/json');
const fs = require('fs');
const path = require('path');

// Mock WhatsApp Service to prevent real messages
jest.mock('../whatsapp-service', () => ({
    sendMessage: jest.fn().mockResolvedValue({ id: 'mock_msg_id' }),
    getState: jest.fn().mockReturnValue('ready')
}));

describe('OMS Logic Integrity Suite (QA STRICT MODE)', () => {
    // Phase A-3: every API route requires authentication; this suite acts as SuperAdmin.
    let api;
    beforeAll(async () => { api = await authedRequest(app, 'superadmin'); });

    const testCustomer = '8801700000000';
    
    beforeAll(async () => {
        // Ensure we are using test_data.db and it's clean
        // db.js handles the path based on NODE_ENV
        await new Promise(r => setTimeout(r, 1000)); // Wait for DB init
    });

    beforeEach(async () => {
        // Clean up tables for fresh test
        await truncateTables(['orders', 'customers', 'order_payments', 'outgoing_queue', 'customer_ledger_entries']);
    });

    const ledgerBalance = async (number) => Number((await testQuery(
        'SELECT coalesce(sum(amount), 0) AS b FROM customer_ledger_entries WHERE customer_number = $1', [number])).rows[0].b);

    /**
     * SCENARIO A: a second order for the same open address is added INTO the open order (B-2)
     */
    test('Scenario A: Should add items to the open order for the same address', async () => {
        const res1 = await api.post('/api/oms/orders').send({
            customer_number: testCustomer, customer_name: 'Test User',
            items: [{ id: 1, name: 'Item 1', qty: 1, price: 100 }], total_amount: 100
        });
        expect(res1.body.success).toBe(true);
        const res2 = await api.post('/api/oms/orders').send({
            customer_number: testCustomer, items: [{ id: 2, name: 'Item 2', qty: 1, price: 200 }], total_amount: 200
        });
        expect(res2.body.success).toBe(true);
        expect(res2.body.merged).toBe(true);
        expect(res2.body.order.id).toBe(res1.body.order.id);   // same order number, no merge chain

        const items = parseJson(res2.body.order.items, []);
        expect(items.map((i) => i.name)).toEqual(['Item 1', 'Item 2']);
        expect(Number(res2.body.order.total_amount)).toBe(300);
        expect(await ledgerBalance(testCustomer)).toBe(300);
    });

    /**
     * SCENARIO B: old debt stays in the ledger (no transfer into the new order) and payments clear it
     */
    test('Scenario B: Previous debt is carried by the ledger, not by the new order', async () => {
        const res1 = await api.post('/api/oms/orders').send({
            customer_number: testCustomer, items: [{ id: 1, name: 'Item 1', qty: 1, price: 500 }],
            total_amount: 500, shipping_address: 'Test Address'
        });
        const orderId1 = res1.body.order.id;
        await api.patch(`/api/oms/orders/${orderId1}/status`).send({ status: 'delivered' });
        expect(await ledgerBalance(testCustomer)).toBe(500);

        const res2 = await api.post('/api/oms/orders').send({
            customer_number: testCustomer, items: [{ id: 2, name: 'Item 2', qty: 1, price: 300 }], total_amount: 300
        });
        const orderId2 = res2.body.order.id;
        expect(orderId2).not.toBe(orderId1);
        expect(Number(res2.body.order.due_added)).toBe(0);
        expect(Number(res2.body.order.total_amount)).toBe(300);
        expect(await ledgerBalance(testCustomer)).toBe(800);

        // The memo shows the previous due from the ledger
        const memo = await api.get(`/api/oms/orders/${orderId2}/memo`).expect(200);
        expect(memo.body).toMatchObject({ todayTotal: 300, previousBalance: 500, balance: 800 });

        await api.patch(`/api/oms/orders/${orderId1}/payment`).send({ amount: 500, idempotency_key: `scenB-1-${Date.now()}` }).expect(200);
        await api.patch(`/api/oms/orders/${orderId2}/payment`).send({ amount: 300, idempotency_key: `scenB-2-${Date.now()}` }).expect(200);
        expect(await ledgerBalance(testCustomer)).toBe(0);
        expect((await api.get(`/api/oms/orders/${orderId1}`)).body.order.payment_status).toBe('paid');
    });

    /**
     * SCENARIO C: cancelling a later order leaves the earlier debt untouched
     */
    test('Scenario C: Cancelling a newer order reverses only that order', async () => {
        const res1 = await api.post('/api/oms/orders').send({
            customer_number: testCustomer, items: [{ id: 1, name: 'Item 1', qty: 1, price: 1000 }],
            total_amount: 1000, shipping_address: 'Test Address'
        });
        await api.patch(`/api/oms/orders/${res1.body.order.id}/status`).send({ status: 'delivered' });
        const res2 = await api.post('/api/oms/orders').send({
            customer_number: testCustomer, items: [{ id: 2, name: 'Item 2', qty: 1, price: 500 }], total_amount: 500
        });
        expect(await ledgerBalance(testCustomer)).toBe(1500);

        await api.patch(`/api/oms/orders/${res2.body.order.id}/status`).send({ status: 'cancelled' }).expect(200);
        expect(await ledgerBalance(testCustomer)).toBe(1000);
    });

    /**
     * 📊 SCENARIO D: LTV Integration
     */
    test('Scenario D: Should update Lifetime Value (LTV) correctly', async () => {
        // 1. Complete an order
        const res = await api
            .post('/api/oms/orders')
            .send({
                customer_number: testCustomer,
                items: [{ id: 1, name: 'Item 1', qty: 1, price: 1000 }],
                total_amount: 1000,
                shipping_address: 'Test Address'
            });
        const orderId = res.body.order.id;
        
        await api.patch(`/api/oms/orders/${orderId}/status`).send({ status: 'delivered' });

        // 2. Verify LTV
        let customer = await db.getCustomerByNumber(testCustomer);
        expect(customer.lifetime_value).toBe(1000);

        // 3. Cancel the order
        await api.patch(`/api/oms/orders/${orderId}/status`).send({ status: 'cancelled' });

        // 4. Verify LTV reset
        customer = await db.getCustomerByNumber(testCustomer);
        expect(customer.lifetime_value).toBe(0);
    });
});
