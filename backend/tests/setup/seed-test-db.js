/**
 * Minimal fixtures for the isolated *_test database (applied by globalSetup after migrations).
 *
 * Everything here is TEST-ONLY data. The superadmin credentials below exist solely in the
 * throwaway test DB and are what tests/integration/enterprise_api.test.js logs in with.
 * They must never be reused for a real account.
 */
'use strict';

const bcrypt = require('bcryptjs');
const { Client } = require('pg');
const { performCutover } = require('../../core/ledger/cutover');

const TEST_TENANT_ID = '00000000-0000-0000-0000-000000000001';
const TEST_SUPERADMIN = { email: 'admin@fishbusiness.com', password: 'Admin@123456' };

/**
 * @param {import('pg').ClientConfig} cfg connection config of the test DB
 */
const seedTestDb = async (cfg) => {
    const client = new Client(cfg);
    await client.connect();
    try {
        const { rows } = await client.query('SELECT current_database() AS name');
        if (!rows[0].name.endsWith('_test')) throw new Error(`[seed-test-db] Refusing to seed "${rows[0].name}".`);

        await client.query('BEGIN');
        await client.query(
            `INSERT INTO tenants (id, business_name, slug, status)
             VALUES ($1, 'Fresh Flow BD (Test)', 'fresh-flow-bd-test', 'active')`,
            [TEST_TENANT_ID]
        );
        const hash = await bcrypt.hash(TEST_SUPERADMIN.password, 4); // low cost: test speed only
        await client.query(
            `INSERT INTO users (id, tenant_id, name, email, password_hash, role, status)
             VALUES (gen_random_uuid(), NULL, 'Platform SuperAdmin', $1, $2, 'superadmin', 'active')`,
            [TEST_SUPERADMIN.email, hash]
        );
        await client.query(
            `INSERT INTO intelligent_product_catalog (tenant_id, name, price, stock_quantity, source)
             VALUES ($1, 'রুই মাছ (Test Rui)', '450', 100, 'manual')`,
            [TEST_TENANT_ID]
        );
        // A fresh test DB starts with the ledger already live (Phase B-1b): every test runs with the
        // posting triggers on. Tests that need the pre-cutover state delete the ledger_state row.
        await performCutover(client);
        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        await client.end();
    }
};

module.exports = { seedTestDb, TEST_TENANT_ID, TEST_SUPERADMIN };
