/**
 * Auth helpers for tests: real users in the *_test DB + real JWTs, so requests go through the
 * actual access gate (no bypass in application code).
 *
 *   const api = await authedRequest(app, 'operator');
 *   await api.get('/api/customers').expect(200);
 */
'use strict';

const request = require('supertest');
const { generateTokens, hashPassword } = require('../../core/auth/auth-service');
const { testQuery } = require('./test-db');
const { TEST_TENANT_ID } = require('../setup/seed-test-db');

const userCache = new Map();

/** Returns (creating on first use) an active user with the given role in the test tenant. */
const ensureUser = async (role) => {
    if (userCache.has(role)) return userCache.get(role);
    const email = role === 'superadmin' ? 'admin@fishbusiness.com' : `${role}@test.local`;
    let res = await testQuery('SELECT * FROM users WHERE email = $1', [email]);
    if (res.rows.length === 0) {
        res = await testQuery(
            `INSERT INTO users (id, tenant_id, name, email, password_hash, role, status)
             VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, 'active') RETURNING *`,
            [role === 'superadmin' ? null : TEST_TENANT_ID, `Test ${role}`, email, await hashPassword('Test-only-password-1'), role]
        );
    }
    const user = res.rows[0];
    userCache.set(role, user);
    return user;
};

const tokenFor = async (role = 'superadmin') => generateTokens(await ensureUser(role)).accessToken;

/** supertest wrapper whose requests carry a Bearer token for `role`. */
const authedRequest = async (app, role = 'superadmin') => {
    const token = await tokenFor(role);
    const wrap = (method) => (url) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
    return { get: wrap('get'), post: wrap('post'), put: wrap('put'), patch: wrap('patch'), delete: wrap('delete'), token };
};

/** Forget cached users (call after truncating the users table). */
const resetAuthCache = () => userCache.clear();

module.exports = { ensureUser, tokenFor, authedRequest, resetAuthCache };
