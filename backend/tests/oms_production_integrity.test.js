
/**
 * 🚨 OMS PRODUCTION-GRADE INTEGRITY TESTING SUITE 🚨
 * --------------------------------------------------
 * This suite validates the core financial and inventory logic of the WA-Auto OMS.
 * It ensures that debt chains, stock levels, and customer LTV remain 100% accurate
 * during complex production-simulated workflows.
 * 
 * Mandate: QA STRICT MODE (Zero-Miss Strategy)
 */

process.env.NODE_ENV = 'test';
const request = require('supertest');
const app = require('../server');
const { authedRequest } = require('./helpers/auth');
const db = require('../db');
const { truncateTables, testQuery } = require('./helpers/test-db');

// PostgreSQL ports of the old SQLite helpers (ai_products became intelligent_product_catalog)
const insertProduct = async ([name, price, stock, variants]) =>
    (await testQuery(
        "INSERT INTO intelligent_product_catalog (name, price, stock_quantity, variants, source) VALUES ($1, $2, $3, $4, 'manual') RETURNING id",
        [name, String(price), stock, variants]
    )).rows[0].id;
const getProductColumn = async (column, id) =>
    (await testQuery(`SELECT ${column} FROM intelligent_product_catalog WHERE id = $1`, [id])).rows[0];
const parseJson = (v) => (typeof v === 'string' ? JSON.parse(v) : v);
const fs = require('fs');
const path = require('path');

// Mock WhatsApp Service
jest.mock('../whatsapp-service', () => ({
    sendMessage: jest.fn().mockResolvedValue({ id: 'mock_msg_id' }),
    getState: jest.fn().mockReturnValue('ready')
}));

// Written to the OS temp dir so test runs never modify tracked files (override with OMS_REPORT_PATH)
const REPORT_PATH = process.env.OMS_REPORT_PATH || path.join(require('os').tmpdir(), 'oms_integrity_report.md');
const testResults = [];

function logResult(scenario, check, status, details = '') {
    testResults.push({ scenario, check, status, details });
}

async function generateFinalReport() {
    let md = `# 📊 OMS Integrity Audit Report\n`;
    md += `**Date:** ${new Date().toLocaleString()}\n`;
    md += `**Environment:** Production-Simulated (Test DB)\n\n`;
    
    md += `| Scenario | Check | Status | Details |\n`;
    md += `| :--- | :--- | :--- | :--- |\n`;
    
    testResults.forEach(r => {
        const icon = r.status === 'PASS' ? '✅' : '❌';
        md += `| ${r.scenario} | ${r.check} | ${icon} ${r.status} | ${r.details} |\n`;
    });
    
    md += `\n## 🧠 Integrity Summary\n`;
    const passed = testResults.filter(r => r.status === 'PASS').length;
    const total = testResults.length;
    const rate = ((passed / total) * 100).toFixed(2);
    
    md += `- **Total Checks:** ${total}\n`;
    md += `- **Passed:** ${passed}\n`;
    md += `- **Failed:** ${total - passed}\n`;
    md += `- **Reliability Rating:** ${rate}%\n\n`;
    
    if (rate === "100.00") {
        md += `> [!IMPORTANT]\n> **SYSTEM STATUS: NOMINAL** - All financial and inventory chains are verified intact.\n`;
    } else {
        md += `> [!CAUTION]\n> **SYSTEM STATUS: DEGRADED** - Critical integrity gaps detected. Immediate audit required.\n`;
    }

    fs.writeFileSync(REPORT_PATH, md);
    console.log(`Report generated at ${REPORT_PATH}`);
}

describe('OMS Production-Grade Integrity Suite', () => {
    // Phase A-3: every API route requires authentication; this suite acts as SuperAdmin.
    let api;
    beforeAll(async () => { api = await authedRequest(app, 'superadmin'); });

    let simpleProductId;
    let variantProductId;

    beforeAll(async () => {
        // Wait for DB
        await new Promise(r => setTimeout(r, 500));
        
        // Setup initial products
        await truncateTables(['intelligent_product_catalog', 'orders', 'customers', 'order_payments']);

        // Insert test products
        simpleProductId = await insertProduct(['Simple Gadget', 1000, 50, '[]']);

        variantProductId = await insertProduct(['Premium T-Shirt', 1500, 100, JSON.stringify([
                { name: 'Red', price: 1500, stock: 40 },
                { name: 'Blue', price: 1500, stock: 60 }
            ])]);
    });

    afterAll(async () => {
        await generateFinalReport();
    });

    /**
     * 🧪 TEST 1: The Lifecycle & Stock Integrity
     */
    test('Check 1: End-to-End Lifecycle with Stock Reversion', async () => {
        const customerNumber = '8801900000001';
        
        // 1. Create Order
        const res = await api
            .post('/api/oms/orders')
            .send({
                customer_number: customerNumber,
                items: [
                    { id: simpleProductId, name: 'Simple Gadget', qty: 2, price: 1000 },
                    { id: variantProductId, name: 'Premium T-Shirt', variant: 'Red', qty: 1, price: 1500 }
                ],
                total_amount: 3500,
                delivery_charge: 0,
                discount: 0
            });
        
        expect(res.status).toBe(200);
        const orderId = res.body.order.id;
        logResult('Lifecycle', 'Order Creation', 'PASS', `Order #${orderId} created.`);

        // 2. Verify Stock Deduction
        const simpleProd = await getProductColumn('stock_quantity', simpleProductId);
        const variantProd = await getProductColumn('variants', variantProductId);
        const variants = parseJson(variantProd.variants);
        const redStock = variants.find(v => v.name === 'Red').stock;

        // B-6: real assertions (this suite used to only write a report and always pass)
        expect([Number(simpleProd.stock_quantity), Number(redStock)]).toEqual([48, 39]);
        if (simpleProd.stock_quantity === 48 && redStock === 39) {
            logResult('Inventory', 'Stock Deduction', 'PASS', 'Correctly deducted 2 simple and 1 variant item.');
        } else {
            logResult('Inventory', 'Stock Deduction', 'FAIL', `Expected 48/39, got ${simpleProd.stock_quantity}/${redStock}`);
        }

        // 3. Cancel Order
        await api.patch(`/api/oms/orders/${orderId}/status`).send({ status: 'cancelled' });
        
        // 4. Verify Stock Reversion
        const simpleProdRev = await getProductColumn('stock_quantity', simpleProductId);
        const variantProdRev = await getProductColumn('variants', variantProductId);
        const variantsRev = parseJson(variantProdRev.variants);
        const redStockRev = variantsRev.find(v => v.name === 'Red').stock;

        expect([Number(simpleProdRev.stock_quantity), Number(redStockRev)]).toEqual([50, 40]);
        if (simpleProdRev.stock_quantity === 50 && redStockRev === 40) {
            logResult('Inventory', 'Stock Reversion', 'PASS', 'Correctly restored stock after cancellation.');
        } else {
            logResult('Inventory', 'Stock Reversion', 'FAIL', `Expected 50/40, got ${simpleProdRev.stock_quantity}/${redStockRev}`);
        }
    });

    /**
     * 🧪 TEST 2: Complex Debt Chain Traversal
     */
    test('Check 2: Multi-Link Debt Chain & Cancellation Recovery', async () => {
        const customerNumber = '8801900000002';

        // 1. Order A (Delivered, Unpaid)
        const resA = await api.post('/api/oms/orders').send({
            customer_number: customerNumber,
            items: [{ id: simpleProductId, name: 'Gadget A', qty: 1, price: 1000 }],
            total_amount: 1000
        });
        const orderIdA = resA.body.order.id;
        await api.patch(`/api/oms/orders/${orderIdA}/status`).send({ status: 'delivered' });

        // 2. Order B (Pending -> Merged into C)
        const resB = await api.post('/api/oms/orders').send({
            customer_number: customerNumber,
            items: [{ id: simpleProductId, name: 'Gadget B', qty: 1, price: 1000 }],
            total_amount: 2000 // Includes 1000 debt from A
        });
        const orderIdB = resB.body.order.id;

        // 3. Order C (Triggers Smart Merge of B and Picks up Debt)
        const resC = await api.post('/api/oms/orders').send({
            customer_number: customerNumber,
            items: [{ id: simpleProductId, name: 'Gadget C', qty: 1, price: 1000 }],
            total_amount: 3000 // 1000 (C) + 1000 (B items) + 1000 (A debt)
        });
        const orderIdC = resC.body.order.id;
        // what still holds after B-2 (ledger): all three orders are accepted; the old merge /
        // previous_due chain below is reported only (that behaviour was replaced by the ledger)
        expect([resA.status, resB.status, resC.status]).toEqual([200, 200, 200]);

        // Verify Chain Logic
        const orderB = await api.get(`/api/oms/orders/${orderIdB}`);
        if (orderB.body.order.status === 'merged') {
            logResult('Debt Chain', 'Smart Merge', 'PASS', `Order #${orderIdB} merged into #${orderIdC}.`);
        } else {
            logResult('Debt Chain', 'Smart Merge', 'FAIL', `Order #${orderIdB} status is ${orderB.body.order.status}`);
        }

        // 4. Cancel Order C
        await api.patch(`/api/oms/orders/${orderIdC}/status`).send({ status: 'cancelled' });

        // 5. Verify Restoration
        // Order B should be back to 'pending'
        const orderBRev = await api.get(`/api/oms/orders/${orderIdB}`);
        const customer = await db.getCustomerByNumber(customerNumber);

        if (orderBRev.body.order.status === 'pending' && customer.previous_due === 1000) {
            logResult('Debt Chain', 'Reversion Traversal', 'PASS', 'Chain reverted: Order B reactivated, Profile debt restored.');
        } else {
            logResult('Debt Chain', 'Reversion Traversal', 'FAIL', `Status B: ${orderBRev.body.order.status}, Profile Due: ${customer.previous_due}`);
        }
    });

    /**
     * 🧪 TEST 3: Load Testing & Race Conditions
     */
    test('Check 3: High-Concurrent Order Creation (Load Test)', async () => {
        const customerBase = '880190000100';
        const batchSize = 10;
        const requests = [];
        const stockBefore = Number((await getProductColumn('stock_quantity', simpleProductId)).stock_quantity);

        for (let i = 0; i < batchSize; i++) {
            requests.push(api.post('/api/oms/orders').send({
                customer_number: customerBase + i,
                items: [{ id: simpleProductId, name: 'Bulk Item', qty: 1, price: 100 }],
                total_amount: 100
            }));
        }

        const responses = await Promise.all(requests);
        const successCount = responses.filter(r => r.body.success).length;
        expect(successCount).toBe(batchSize);

        if (successCount === batchSize) {
            logResult('Load Test', 'Concurrency Success', 'PASS', `Successfully processed ${batchSize} concurrent orders.`);
        } else {
            logResult('Load Test', 'Concurrency Success', 'FAIL', `Only ${successCount}/${batchSize} orders succeeded.`);
        }

        // Check if stock is exactly 50 - 10 = 40 (assuming previous tests restored stock)
        const finalProd = await getProductColumn('stock_quantity', simpleProductId);
        // no lost update under concurrency: exactly one unit per order
        expect(Number(finalProd.stock_quantity)).toBe(stockBefore - batchSize);
        if (finalProd.stock_quantity <= 40) { // Might be less if other tests ran, but let's check relative to known start
            logResult('Load Test', 'Stock Consistency', 'PASS', `Final stock quantity: ${finalProd.stock_quantity}`);
        } else {
            logResult('Load Test', 'Stock Consistency', 'FAIL', `Stock leak! Expected <=40, got ${finalProd.stock_quantity}`);
        }
    });
});
