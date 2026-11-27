/**
 * Phase A-3: global route protection.
 *  - every registered route has a permission rule (default deny keeps working as routes are added)
 *  - every non-public route rejects requests without a token
 *  - role matrix for the agreed boundaries (only GETs or expected-403 writes: no side effects)
 */
'use strict';

const request = require('supertest');
const app = require('../../server');
const { collectRoutes } = require('../../core/auth/route-introspection');
const { findRule } = require('../../core/auth/route-permissions');
const { authedRequest } = require('../helpers/auth');

const routes = collectRoutes(app).filter((r) => r.path.startsWith('/api') || ['/customers', '/messages', '/upload', '/send-message'].includes(r.path));
const concrete = (p) => p.replace(/:[^/]+/g, '1').replace(/\/$/, '') || '/';

describe('route permission coverage', () => {
    test('the app registers the expected number of API routes', () => {
        expect(routes.length).toBeGreaterThan(150);
    });

    test('every registered API route has a permission rule', () => {
        const missing = routes.filter((r) => !findRule(r.method, concrete(r.path))).map((r) => `${r.method} ${r.path}`);
        expect(missing).toEqual([]);
    });

    test('every non-public API route answers 401 without a token', async () => {
        const unexpected = [];
        for (const r of routes) {
            const rule = findRule(r.method, concrete(r.path));
            if (rule && rule.public) continue;
            const res = await request(app)[r.method.toLowerCase()](concrete(r.path));
            if (res.status !== 401) unexpected.push(`${r.method} ${r.path} -> ${res.status}`);
        }
        expect(unexpected).toEqual([]);
    });

    test('a garbage or expired-format token is rejected with 401 (fish module no longer falls back to superadmin)', async () => {
        const res = await request(app).get('/api/v1/fish/catalog').set('Authorization', 'Bearer not-a-jwt');
        expect(res.status).toBe(401);
        const noToken = await request(app).post('/api/v1/fish/orders/create').send({ customerNumber: '8801700000000', items: [{ name: 'x', qty: 1, price: 1 }] });
        expect(noToken.status).toBe(401);
    });

    test('an authenticated request to an unknown /api route is denied (default deny)', async () => {
        const api = await authedRequest(app, 'superadmin');
        const res = await api.get('/api/this-route-does-not-exist');
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('NO_RULE');
    });
});

describe('role matrix', () => {
    let as;
    beforeAll(async () => {
        as = {
            superadmin: await authedRequest(app, 'superadmin'),
            manager: await authedRequest(app, 'manager'),
            operator: await authedRequest(app, 'operator'),
            accountant: await authedRequest(app, 'accountant'),
        };
    });

    // [role, method, path, expected] — expected 'ok' means "passed the gate" (not 401/403)
    const cases = [
        ['superadmin', 'get', '/api/ai-brain/configs', 'ok'],
        ['manager', 'get', '/api/ai-brain/configs', 403],          // AI keys: superadmin only
        ['operator', 'get', '/api/ai-brain/configs', 403],
        ['accountant', 'get', '/api/ai-brain/configs', 403],
        ['manager', 'post', '/api/v1/plugins/fish-business/toggle', 403], // plugin config: superadmin only
        ['manager', 'get', '/api/campaigns', 'ok'],
        ['operator', 'get', '/api/campaigns', 403],                // no campaigns for operators
        ['operator', 'post', '/api/campaigns/run-instant', 403],
        ['operator', 'get', '/api/customers', 'ok'],
        ['operator', 'get', '/api/messages', 'ok'],
        ['operator', 'delete', '/api/contacts/1', 403],            // no deletes for operators
        ['operator', 'post', '/api/contacts/bulk-delete', 403],
        ['operator', 'put', '/api/ai-brain/products/1', 403],      // no catalog/price edits
        ['operator', 'get', '/api/ai-brain/products', 'ok'],
        ['operator', 'get', '/api/oms/orders', 'ok'],
        ['operator', 'patch', '/api/oms/orders/1/payment', 403],   // payments are accountant/manager
        ['operator', 'get', '/api/ai-brain/suppliers', 403],       // no supplier/profit finance
        ['operator', 'get', '/api/ai-brain/finance/overview', 403],
        ['operator', 'get', '/api/v1/fish/catalog', 'ok'],         // fish plugin via inherited 'default'
        ['accountant', 'get', '/api/messages', 403],               // no WhatsApp chat
        ['accountant', 'post', '/api/send-message', 403],
        ['accountant', 'get', '/api/campaigns', 403],
        ['accountant', 'delete', '/api/contacts/1', 403],
        ['accountant', 'get', '/api/settings', 403],
        ['accountant', 'get', '/api/ai-brain/expenses', 'ok'],
        ['accountant', 'get', '/api/ai-brain/suppliers', 'ok'],
        ['accountant', 'get', '/api/v1/fish/dues', 'ok'],
        ['accountant', 'get', '/api/oms/orders', 'ok'],
    ];

    test.each(cases)('%s %s %s -> %s', async (role, method, path, expected) => {
        const res = await as[role][method](path);
        if (expected === 'ok') {
            expect([401, 403]).not.toContain(res.status);
        } else {
            expect(res.status).toBe(expected);
        }
    });
});
