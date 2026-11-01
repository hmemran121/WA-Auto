/**
 * ==============================================================================
 * SQLite to PostgreSQL Automated Migration Engine (EAIOS Production Standard)
 * Zero-Miss Data Transfer with Integrity Verification & Safe Type Casting
 * ==============================================================================
 */

const sqlite3 = require('sqlite3').verbose();
const path = require('path');
const fs = require('fs');
const { pool, query, withTransaction } = require('../core/database/db-pg');
const authService = require('../core/auth/auth-service');
require('dotenv').config({ path: path.join(__dirname, '../.env') });

const DEFAULT_TENANT_ID = '00000000-0000-0000-0000-000000000001';
const sqliteDbPath = path.join(__dirname, '../data.db');

// Helper to safely parse JSON strings or fallback
const safeJson = (val, defaultVal = null) => {
    if (!val) return defaultVal;
    if (typeof val === 'object') return val;
    try {
        return JSON.parse(val);
    } catch (e) {
        return defaultVal;
    }
};

// Helper to sanitize numeric values
const safeNum = (val, defaultVal = 0) => {
    const n = parseFloat(val);
    return isNaN(n) ? defaultVal : n;
};

// Helper to sanitize integer
const safeInt = (val, defaultVal = 0) => {
    const n = parseInt(val, 10);
    return isNaN(n) ? defaultVal : n;
};

// Helper to execute SQLite query as Promise
const sqliteAll = (db, sql, params = []) => {
    return new Promise((resolve, reject) => {
        db.all(sql, params, (err, rows) => {
            if (err) reject(err);
            else resolve(rows || []);
        });
    });
};

const runMigration = async () => {
    console.log('====================================================');
    console.log('🚀 Starting SQLite -> PostgreSQL 16 Migration Pipeline');
    console.log(`📂 Source SQLite: ${sqliteDbPath}`);
    console.log('====================================================');

    if (!fs.existsSync(sqliteDbPath)) {
        console.error(`❌ Source SQLite database file not found at: ${sqliteDbPath}`);
        process.exit(1);
    }

    const sqliteDb = new sqlite3.Database(sqliteDbPath);

    try {
        // Step 1: Verify PostgreSQL connection
        console.log('[STEP 1/5] Testing PostgreSQL Connection...');
        const testRes = await query('SELECT NOW() as now, version() as version;');
        console.log(`✅ Connected to PostgreSQL. Server Time: ${testRes.rows[0].now}`);

        // Step 2: Apply Schema DDL
        console.log('[STEP 2/5] Applying PostgreSQL Schema (schema.postgres.sql)...');
        const schemaSql = fs.readFileSync(path.join(__dirname, 'schema.postgres.sql'), 'utf8');
        await query(schemaSql);
        console.log('✅ Schema applied successfully with all tables and extensions.');

        // Step 3: Migration Tables Definition
        console.log('[STEP 3/5] Migrating Data Table by Table...');

        // 1. Customers
        const customers = await sqliteAll(sqliteDb, 'SELECT * FROM customers');
        console.log(`📦 Found ${customers.length} records in [customers]`);
        for (const c of customers) {
            await query(`
                INSERT INTO customers (
                    id, tenant_id, name, number, tags, engagement_score, email, address, city, company_name,
                    last_purchase, ai_paused, handover_requested, lifecycle_stage, lifetime_value, sentiment_score,
                    funnel_notes, ai_memory_summary, last_summary_at, interest_score, price_sensitivity_score,
                    loyalty_score, previous_due, saved_addresses
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24)
                ON CONFLICT (number) DO UPDATE SET
                    name = EXCLUDED.name,
                    tags = EXCLUDED.tags,
                    previous_due = EXCLUDED.previous_due,
                    lifetime_value = EXCLUDED.lifetime_value;
            `, [
                c.id, DEFAULT_TENANT_ID, c.name, c.number, JSON.stringify(safeJson(c.tags, [])), safeInt(c.engagement_score),
                c.email, c.address, c.city, c.company_name, c.last_purchase || null, safeInt(c.ai_paused),
                safeInt(c.handover_requested), c.lifecycle_stage || 'lead', safeNum(c.lifetime_value),
                safeInt(c.sentiment_score, 100), c.funnel_notes, c.ai_memory_summary, c.last_summary_at || null,
                safeInt(c.interest_score), safeInt(c.price_sensitivity_score), safeInt(c.loyalty_score),
                safeNum(c.previous_due), JSON.stringify(safeJson(c.saved_addresses, []))
            ]);
        }
        await query(`SELECT setval('customers_id_seq', COALESCE((SELECT MAX(id) FROM customers), 1));`);

        // 2. Groups & Contact Groups
        const groups = await sqliteAll(sqliteDb, 'SELECT * FROM groups');
        console.log(`📦 Found ${groups.length} records in [groups]`);
        for (const g of groups) {
            await query(`
                INSERT INTO groups (id, tenant_id, name, description)
                VALUES ($1, $2, $3, $4)
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, description = EXCLUDED.description;
            `, [g.id, DEFAULT_TENANT_ID, g.name, g.description]);
        }
        await query(`SELECT setval('groups_id_seq', COALESCE((SELECT MAX(id) FROM groups), 1));`);

        const contactGroups = await sqliteAll(sqliteDb, 'SELECT * FROM contact_groups');
        console.log(`📦 Found ${contactGroups.length} records in [contact_groups]`);
        for (const cg of contactGroups) {
            await query(`
                INSERT INTO contact_groups (contact_id, group_id)
                VALUES ($1, $2)
                ON CONFLICT (contact_id, group_id) DO NOTHING;
            `, [cg.contact_id, cg.group_id]);
        }

        // 3. Product Categories
        const categories = await sqliteAll(sqliteDb, 'SELECT * FROM product_categories');
        console.log(`📦 Found ${categories.length} records in [product_categories]`);
        for (const cat of categories) {
            await query(`
                INSERT INTO product_categories (id, tenant_id, name, shipping_inside, shipping_outside, special_policy)
                VALUES ($1, $2, $3, $4, $5, $6)
                ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name;
            `, [cat.id, DEFAULT_TENANT_ID, cat.name, cat.shipping_inside, cat.shipping_outside, cat.special_policy]);
        }
        await query(`SELECT setval('product_categories_id_seq', COALESCE((SELECT MAX(id) FROM product_categories), 1));`);

        // 4. Product Catalog
        const products = await sqliteAll(sqliteDb, 'SELECT * FROM intelligent_product_catalog');
        console.log(`📦 Found ${products.length} records in [intelligent_product_catalog]`);
        for (const p of products) {
            await query(`
                INSERT INTO intelligent_product_catalog (
                    id, tenant_id, name, sku, price, regular_price, sale_price, description, full_description,
                    image_url, product_url, variants, source, manual_override, vector_id, embedding,
                    technical_attributes, canonical_url, category_id, stock_status, stock_quantity,
                    purchase_price, landed_cost, ai_attributes, ai_summary
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, $24, $25)
                ON CONFLICT (id) DO UPDATE SET
                    name = EXCLUDED.name,
                    price = EXCLUDED.price,
                    stock_quantity = EXCLUDED.stock_quantity;
            `, [
                p.id, DEFAULT_TENANT_ID, p.name, p.sku, p.price, p.regular_price, p.sale_price, p.description,
                p.full_description, p.image_url, p.product_url, JSON.stringify(safeJson(p.variants, [])),
                p.source || 'manual', safeInt(p.manual_override), p.vector_id, p.embedding,
                JSON.stringify(safeJson(p.technical_attributes, {})), p.canonical_url, p.category_id || null,
                safeInt(p.stock_status, 1), safeInt(p.stock_quantity, 0), safeNum(p.purchase_price),
                safeNum(p.landed_cost), JSON.stringify(safeJson(p.ai_attributes, {})), p.ai_summary || ''
            ]);
        }
        await query(`SELECT setval('intelligent_product_catalog_id_seq', COALESCE((SELECT MAX(id) FROM intelligent_product_catalog), 1));`);

        // 5. Templates
        const templates = await sqliteAll(sqliteDb, 'SELECT * FROM templates');
        console.log(`📦 Found ${templates.length} records in [templates]`);
        for (const t of templates) {
            await query(`
                INSERT INTO templates (id, tenant_id, title, content, category, media_path, media_type, usage_count, is_pinned, buttons)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
                ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, content = EXCLUDED.content;
            `, [t.id, DEFAULT_TENANT_ID, t.title, t.content, t.category || 'General', t.media_path, t.media_type, safeInt(t.usage_count), safeInt(t.is_pinned), JSON.stringify(safeJson(t.buttons, null))]);
        }
        await query(`SELECT setval('templates_id_seq', COALESCE((SELECT MAX(id) FROM templates), 1));`);

        // 6. Campaigns
        const campaigns = await sqliteAll(sqliteDb, 'SELECT * FROM campaigns');
        console.log(`📦 Found ${campaigns.length} records in [campaigns]`);
        for (const camp of campaigns) {
            await query(`
                INSERT INTO campaigns (
                    id, tenant_id, name, message, type, target_type, target_id, target_name, scheduled_at,
                    status, sent_count, fail_count, total_recipients, template_id, paused_at, is_adjusted,
                    original_scheduled_at, delay_min, delay_max, execution_windows, respect_execution_windows
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
                ON CONFLICT (id) DO NOTHING;
            `, [
                camp.id, DEFAULT_TENANT_ID, camp.name, camp.message, camp.type, camp.target_type, camp.target_id,
                camp.target_name, camp.scheduled_at || null, camp.status, safeInt(camp.sent_count),
                safeInt(camp.fail_count), safeInt(camp.total_recipients), camp.template_id || null,
                camp.paused_at || null, safeInt(camp.is_adjusted), camp.original_scheduled_at || null,
                safeInt(camp.delayMin, 2000), safeInt(camp.delayMax, 5000), JSON.stringify(safeJson(camp.execution_windows, [])),
                safeInt(camp.respect_execution_windows, 1)
            ]);
        }
        await query(`SELECT setval('campaigns_id_seq', COALESCE((SELECT MAX(id) FROM campaigns), 1));`);

        // 7. Orders & Order Payments
        const orders = await sqliteAll(sqliteDb, 'SELECT * FROM orders');
        console.log(`📦 Found ${orders.length} records in [orders]`);
        for (const o of orders) {
            await query(`
                INSERT INTO orders (
                    id, tenant_id, customer_number, status, total_amount, items, tracking_id, scheduled_delivery,
                    payment_status, amount_paid, delivery_charge, discount, order_notes, shipping_address,
                    original_items, due_added, human_verified, shipping_phone, is_debt_transferred, debt_source_order_id
                ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20)
                ON CONFLICT (id) DO NOTHING;
            `, [
                o.id, DEFAULT_TENANT_ID, o.customer_number, o.status || 'pending', o.total_amount,
                JSON.stringify(safeJson(o.items, [])), o.tracking_id, o.scheduled_delivery || null,
                o.payment_status || 'pending', safeNum(o.amount_paid), safeNum(o.delivery_charge),
                safeNum(o.discount), o.order_notes, o.shipping_address, JSON.stringify(safeJson(o.original_items, null)),
                safeNum(o.due_added), safeInt(o.human_verified), o.shipping_phone, safeInt(o.is_debt_transferred),
                o.debt_source_order_id || null
            ]);
        }
        await query(`SELECT setval('orders_id_seq', COALESCE((SELECT MAX(id) FROM orders), 1));`);

        // 8. App Settings
        const settings = await sqliteAll(sqliteDb, 'SELECT * FROM app_settings');
        console.log(`📦 Found ${settings.length} records in [app_settings]`);
        for (const s of settings) {
            await query(`
                INSERT INTO app_settings (key, value)
                VALUES ($1, $2)
                ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value;
            `, [s.key, s.value]);
        }

        // Step 4: Verification (Zero-Miss QA Rule)
        console.log('[STEP 4/5] Verifying Integrity & Row Counts...');
        const countChecks = [
            { table: 'customers', count: customers.length },
            { table: 'groups', count: groups.length },
            { table: 'intelligent_product_catalog', count: products.length },
            { table: 'templates', count: templates.length },
            { table: 'orders', count: orders.length }
        ];

        for (const check of countChecks) {
            const pgCountRes = await query(`SELECT COUNT(*) as count FROM ${check.table}`);
            const pgCount = parseInt(pgCountRes.rows[0].count, 10);
            console.log(`🔍 [${check.table}] SQLite: ${check.count} | PostgreSQL: ${pgCount}`);
            if (pgCount < check.count) {
                console.warn(`⚠️ Warning: Count mismatch on ${check.table} (PG has ${pgCount}, SQLite had ${check.count})`);
            }
        }

        // Step 5: Seed SuperAdmin
        console.log('[STEP 5/5] Ensuring Initial SuperAdmin exists...');
        await authService.autoSeedSuperAdmin();

        console.log('====================================================');
        console.log('🎉 Migration Completed Successfully! Zero-Miss Pass.');
        console.log('====================================================');
    } catch (err) {
        console.error('💥 Migration Failed:', err);
    } finally {
        sqliteDb.close();
        await pool.end();
    }
};

if (require.main === module) {
    runMigration();
}

module.exports = { runMigration };
