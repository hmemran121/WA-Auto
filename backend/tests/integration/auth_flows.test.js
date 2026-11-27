/**
 * Phase A-2: cookie sessions, refresh rotation + reuse detection, logout, CSRF, rate limit,
 * live status checks, staff role assignment (C-6) and the operator discount cap.
 */
'use strict';

const request = require('supertest');
const app = require('../../server');
const { authedRequest, ensureUser } = require('../helpers/auth');
const { testQuery, truncateTables } = require('../helpers/test-db');
const { invalidateAuthState } = require('../../core/auth/auth-service');
const { TEST_SUPERADMIN } = require('../setup/seed-test-db');

const cookieValue = (res, name) => {
    const all = [].concat(res.headers['set-cookie'] || []);
    const c = all.find((x) => x.startsWith(`${name}=`));
    return c ? decodeURIComponent(c.split(';')[0].slice(name.length + 1)) : null;
};
const cookieHeader = (at, rt) => [at && `wa_at=${at}`, rt && `wa_rt=${rt}`].filter(Boolean).join('; ');

const loginAsAdmin = () => request(app).post('/api/v1/auth/login').send(TEST_SUPERADMIN);

describe('cookie session', () => {
    test('login sets HttpOnly SameSite=Lax cookies and returns permissions', async () => {
        const res = await loginAsAdmin();
        expect(res.status).toBe(200);
        const cookies = [].concat(res.headers['set-cookie']);
        const at = cookies.find((c) => c.startsWith('wa_at='));
        const rt = cookies.find((c) => c.startsWith('wa_rt='));
        expect(at).toMatch(/HttpOnly/);
        expect(at).toMatch(/SameSite=Lax/);
        expect(at).toMatch(/Path=\//);
        expect(rt).toMatch(/HttpOnly/);
        expect(rt).toMatch(/Path=\/api\/v1\/auth/);
        expect(res.body.data.user.permissions).toEqual(expect.arrayContaining(['ai.config', 'orders.create']));
    });

    test('/me works with the access cookie alone', async () => {
        const login = await loginAsAdmin();
        const res = await request(app).get('/api/v1/auth/me').set('Cookie', cookieHeader(cookieValue(login, 'wa_at')));
        expect(res.status).toBe(200);
        expect(res.body.data.user.permissions.length).toBeGreaterThan(0);
    });

    test('cookie-authenticated writes need X-Requested-With (CSRF); reads do not', async () => {
        const login = await loginAsAdmin();
        const cookie = cookieHeader(cookieValue(login, 'wa_at'));
        const blocked = await request(app).post('/api/templates').set('Cookie', cookie).send({ title: 't', content: 'c' });
        expect(blocked.status).toBe(403);
        expect(blocked.body.code).toBe('CSRF');
        const read = await request(app).get('/api/templates').set('Cookie', cookie);
        expect(read.status).toBe(200);
        const allowed = await request(app).post('/api/templates').set('Cookie', cookie)
            .set('X-Requested-With', 'XMLHttpRequest').send({ title: 'CSRF ok', content: 'c' });
        expect(allowed.status).toBe(200);
    });

    test('a cookie refresh rotates the session and never returns tokens in the body', async () => {
        const login = await loginAsAdmin();
        const rt1 = cookieValue(login, 'wa_rt');
        const res = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookieHeader(null, rt1)).set('X-Requested-With', 'XMLHttpRequest');
        expect(res.status).toBe(200);
        expect(res.body.data.tokens).toBeUndefined();
        const rt2 = cookieValue(res, 'wa_rt');
        expect(rt2).toBeTruthy();
        expect(rt2).not.toBe(rt1);
        const again = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookieHeader(null, rt2)).set('X-Requested-With', 'XMLHttpRequest');
        expect(again.status).toBe(200);
    });
});

describe('CSRF on the public auth endpoints (cookie refresh token)', () => {
    test('cookie refresh without X-Requested-With is refused and the session survives', async () => {
        const login = await loginAsAdmin();
        const rt = cookieValue(login, 'wa_rt');
        const blocked = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookieHeader(null, rt));
        expect(blocked.status).toBe(403);
        expect(blocked.body.code).toBe('CSRF');
        const ok = await request(app).post('/api/v1/auth/refresh').set('Cookie', cookieHeader(null, rt)).set('X-Requested-With', 'XMLHttpRequest');
        expect(ok.status).toBe(200); // the blocked attempt did not rotate or revoke anything
    });

    test('cookie logout without X-Requested-With is refused (no forced logout via cross-site POST)', async () => {
        const login = await loginAsAdmin();
        const rt = cookieValue(login, 'wa_rt');
        const blocked = await request(app).post('/api/v1/auth/logout').set('Cookie', cookieHeader(null, rt));
        expect(blocked.status).toBe(403);
        const out = await request(app).post('/api/v1/auth/logout').set('Cookie', cookieHeader(null, rt)).set('X-Requested-With', 'XMLHttpRequest');
        expect(out.status).toBe(200);
    });
});

describe('refresh token rotation and reuse detection', () => {
    test('re-using a rotated token inside the grace window is rejected without revoking', async () => {
        const login = await loginAsAdmin();
        const a = login.body.data.tokens.refreshToken;
        const first = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: a });
        expect(first.status).toBe(200);
        const b = first.body.data.tokens.refreshToken;

        const race = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: a });
        expect(race.status).toBe(401);
        expect(race.body.code).toBe('REFRESH_RACE');

        const stillValid = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: b });
        expect(stillValid.status).toBe(200);
    });

    test('re-using a rotated token after the grace window revokes every session (theft)', async () => {
        const login = await loginAsAdmin();
        const a = login.body.data.tokens.refreshToken;
        const first = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: a });
        const b = first.body.data.tokens.refreshToken;

        await testQuery("UPDATE user_sessions SET rotated_at = NOW() - INTERVAL '5 minutes' WHERE rotated_at IS NOT NULL");
        const theft = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: a });
        expect(theft.status).toBe(401);
        expect(theft.body.code).toBe('SESSION_INVALID');

        const afterTheft = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: b });
        expect(afterTheft.status).toBe(401);
    });

    test('logout revokes the refresh token and clears cookies', async () => {
        const login = await loginAsAdmin();
        const rt = login.body.data.tokens.refreshToken;
        const out = await request(app).post('/api/v1/auth/logout').send({ refreshToken: rt });
        expect(out.status).toBe(200);
        expect([].concat(out.headers['set-cookie']).some((c) => c.startsWith('wa_at=;'))).toBe(true);
        const refresh = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: rt });
        expect(refresh.status).toBe(401);
    });
});

describe('live account status', () => {
    test('a suspended user is rejected on the next request, before the token expires', async () => {
        const user = await ensureUser('operator');
        const api = await authedRequest(app, 'operator');
        expect((await api.get('/api/customers')).status).toBe(200);

        await testQuery("UPDATE users SET status = 'suspended' WHERE id = $1", [user.id]);
        invalidateAuthState(user.id);
        try {
            const res = await api.get('/api/customers');
            expect(res.status).toBe(401);
        } finally {
            await testQuery("UPDATE users SET status = 'active' WHERE id = $1", [user.id]);
            invalidateAuthState(user.id);
        }
    });
});

describe('login rate limit', () => {
    test('the 11th failed attempt for one account within 15 minutes is throttled', async () => {
        const email = 'ratelimit-target@test.local';
        let last;
        for (let i = 0; i < 11; i++) {
            last = await request(app).post('/api/v1/auth/login').send({ email, password: 'wrong-password' });
        }
        expect(last.status).toBe(429);
        expect(last.headers['retry-after']).toBeDefined();
    });
});

describe('staff creation (C-6)', () => {
    test.each([['superadmin'], ['manager']])('a manager cannot create a %s', async (role) => {
        const api = await authedRequest(app, 'manager');
        const res = await api.post('/api/v1/auth/register-staff')
            .send({ name: 'x', email: `escalate-${role}@test.local`, password: 'long-enough-pw', role });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('ROLE_NOT_ASSIGNABLE');
    });

    test('a manager can create an operator in their own tenant', async () => {
        const manager = await ensureUser('manager');
        const api = await authedRequest(app, 'manager');
        const res = await api.post('/api/v1/auth/register-staff')
            .send({ name: 'New Op', email: `new-op-${Date.now()}@test.local`, password: 'long-enough-pw', role: 'operator', tenantId: '11111111-1111-1111-1111-111111111111' });
        expect(res.status).toBe(200);
        const row = await testQuery('SELECT tenant_id, role FROM users WHERE id = $1', [res.body.data.staff.id]);
        expect(row.rows[0]).toEqual({ tenant_id: manager.tenant_id, role: 'operator' }); // body tenantId ignored
    });

    test('an operator cannot create staff at all', async () => {
        const api = await authedRequest(app, 'operator');
        const res = await api.post('/api/v1/auth/register-staff')
            .send({ name: 'x', email: 'op-creates@test.local', password: 'long-enough-pw', role: 'operator' });
        expect(res.status).toBe(403);
    });
});

describe('operator discount cap (min ৳50 or 2% of items)', () => {
    beforeAll(async () => {
        await truncateTables(['orders', 'order_payments', 'order_logs']);
    });

    const order = (number, discount) => ({
        customer_number: number,
        items: [{ name: 'Rui', qty: 1, price: 1000 }],
        total_amount: 1000 - discount,
        discount,
        shipping_address: 'Test',
    });

    test('operator: ৳100 discount on ৳1000 is refused (cap is ৳20 here)', async () => {
        const api = await authedRequest(app, 'operator');
        const res = await api.post('/api/oms/orders').send(order('8801800000001', 100));
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('DISCOUNT_LIMIT');
    });

    test('operator: ৳20 discount on ৳1000 is allowed', async () => {
        const api = await authedRequest(app, 'operator');
        const res = await api.post('/api/oms/orders').send(order('8801800000002', 20));
        expect(res.status).toBe(200);
    });

    test('manager: ৳100 discount is allowed', async () => {
        const api = await authedRequest(app, 'manager');
        const res = await api.post('/api/oms/orders').send(order('8801800000003', 100));
        expect(res.status).toBe(200);
    });

    test('operator: fish order discount is capped too', async () => {
        const api = await authedRequest(app, 'operator');
        const res = await api.post('/api/v1/fish/orders/create')
            .send({ customerNumber: '8801800000004', items: [{ name: 'Ilish', grossWeightKg: 1, pricePerKg: 1000 }], discount: 100 });
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('DISCOUNT_LIMIT');
    });
});
