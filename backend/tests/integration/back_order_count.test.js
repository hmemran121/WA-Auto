/**
 * The OMS back-order badge: every open browser tab fetched up to 1000 whole products every 30 s only to count
 * those with negative stock (found in the schedule test, 2026-12-06). GET /api/ai-brain/products/back-order-count
 * now returns just the number, for all products (the old way missed any past the first 1000).
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const URL = '/api/ai-brain/products/back-order-count';
const TAG = 'backorder count test';
const add = (stock) => testQuery('INSERT INTO intelligent_product_catalog (name, stock_quantity) VALUES ($1, $2)', [TAG, stock]);
const cleanup = () => testQuery('DELETE FROM intelligent_product_catalog WHERE name = $1', [TAG]);

beforeEach(cleanup);
afterAll(cleanup);

describe(`GET ${URL}`, () => {
    test('counts only products whose stock is below zero, as a number', async () => {
        const api = await authedRequest(app, 'manager');
        const before = (await api.get(URL).expect(200)).body.count;
        expect(typeof before).toBe('number');

        for (const stock of [-2, -0.5, 0, 3, null]) await add(stock);

        const res = await api.get(URL).expect(200);
        expect(res.body).toEqual({ success: true, count: before + 2 }); // no product list in the answer
    });

    test('same access as the product list: operators may read it, no login is refused', async () => {
        const operator = await authedRequest(app, 'operator');
        await operator.get(URL).expect(200);
        await require('supertest')(app).get(URL).expect(401);
    });
});
