/**
 * A-1: the frontend now calls the /api/* forms of the legacy routes (so they pass through the
 * nginx /api proxy in production). The old paths stay as temporary aliases.
 * Also covers the contacts-duplicates query (HAVING alias bug on PostgreSQL).
 */
'use strict';

const request = require('supertest');
const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { truncateTables, testQuery } = require('../helpers/test-db');

describe('legacy routes under /api', () => {
    // Phase A-3: every API route requires authentication; this suite acts as SuperAdmin.
    let api;
    beforeAll(async () => { api = await authedRequest(app, 'superadmin'); });

    beforeAll(async () => {
        await truncateTables(['customers']);
        await testQuery(
            "INSERT INTO customers (name, number) VALUES ('Dup A', '8801711111111'), ('Solo', '8801722222222')"
        );
    });

    test.each([
        ['/api/customers', '/customers'],
        ['/api/messages', '/messages'],
    ])('GET %s works and matches its legacy alias %s', async (apiPath, legacyPath) => {
        const viaApi = await api.get(apiPath);
        const viaLegacy = await api.get(legacyPath);
        expect(viaApi.status).toBe(200);
        expect(viaLegacy.status).toBe(200);
        expect(viaApi.body).toEqual(viaLegacy.body);
    });

    test('POST /api/upload is routed (rejects a request without a file)', async () => {
        const res = await api.post('/api/upload');
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/No file uploaded/);
    });

    test('GET /api/contacts/duplicates runs on PostgreSQL', async () => {
        const res = await api.get('/api/contacts/duplicates');
        expect(res.status).toBe(200);
    });
});
