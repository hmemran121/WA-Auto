/**
 * B-4.3 procurement & finance (tests first): purchases (single and batch, with landed cost and variant
 * stock), suppliers and their ledger, expenses and the finance overview of db.js, written against the adapter
 * versions and kept green after the port to core/repositories/finance.js. Money results are pinned exactly on
 * a fixed set of purchases, expenses and orders (the "before / after sums" check of the plan), including
 * the batch list, open supplier batches, last purchase price, whole-day date ranges and refused date text
 * (the fixes after the port).
 */
'use strict';

const db = require('../../db');
const { testQuery, truncateTables } = require('../helpers/test-db');

const TAG = 'b43fin';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const p = {};

const cleanup = async () => {
    await truncateTables(['stock_procurements', 'supplier_ledger', 'suppliers', 'expenses', 'orders', 'order_payments', 'order_logs', 'customer_ledger_entries', 'stock_movements']);
    await testQuery('DELETE FROM intelligent_product_catalog WHERE name LIKE $1', [`${TAG}%`]);
};

const product = async (name, stock, variants) => (await q(
    'INSERT INTO intelligent_product_catalog (name, stock_quantity, variants) VALUES ($1, $2, $3) RETURNING id',
    [`${TAG}_${name}`, stock, JSON.stringify(variants || [])],
))[0].id;
const productRow = async (id) => (await q('SELECT stock_quantity, variants, purchase_price, landed_cost FROM intelligent_product_catalog WHERE id = $1', [id]))[0];

let logSpy; let warnSpy;
beforeAll(async () => {
    await cleanup();
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => {});
});
afterAll(async () => {
    logSpy.mockRestore();
    warnSpy.mockRestore();
    await cleanup();
});

describe('batch purchase (landed cost, variant stock, supplier ledger, logistics expenses)', () => {
    test('two items, supplier-paid and self-paid logistics, a spot payment: exact sums', async () => {
        p.shirt = await product('shirt', 3, { items: [{ name: 'M', stock: 2 }, { name: 'L', stock: 1 }] });
        p.cap = await product('cap', 3);
        const out = await db.addProcurementsBatch({
            items: [
                { product_id: p.shirt, variant_name: ' m ', quantity: '10', purchase_price: '50', supplier: `${TAG} Traders`, purchase_date: '2026-11-20T10:00:00Z' },
                { product_id: p.cap, quantity: 5, purchase_price: 100, supplier: `${TAG} Traders` },
            ],
            expenses: [
                { purpose: 'Truck', amount: '300', paid_by: 'supplier' },
                { purpose: 'Labour', amount: 100, paid_by: 'self' },
            ],
            payment: { amount: '400', note: 'cash at pickup' },
        });
        expect(Object.keys(out)).toEqual(['success', 'count', 'batchId']);
        expect(out).toMatchObject({ success: true, count: 2 });
        expect(out.batchId).toMatch(/^BATCH-\d+$/);
        p.batch = out.batchId;

        // landed cost: (item value + its share of all 400 logistics, by value) / quantity
        const procs = await q('SELECT product_id, variant_name, quantity, purchase_price, landed_cost, supplier, batch_id, purchase_date FROM stock_procurements ORDER BY id');
        expect(procs).toEqual([
            { product_id: p.shirt, variant_name: ' m ', quantity: 10, purchase_price: 50, landed_cost: 70, supplier: `${TAG} Traders`, batch_id: p.batch, purchase_date: new Date('2026-11-20T10:00:00Z') },
            { product_id: p.cap, variant_name: null, quantity: 5, purchase_price: 100, landed_cost: 140, supplier: `${TAG} Traders`, batch_id: p.batch, purchase_date: new Date('2026-11-20T10:00:00Z') },
        ]);
        expect(await productRow(p.shirt)).toEqual({ stock_quantity: 13, variants: { items: [{ name: 'M', stock: 12 }, { name: 'L', stock: 1 }] }, purchase_price: 50, landed_cost: 70 });
        expect(await productRow(p.cap)).toMatchObject({ stock_quantity: 8, purchase_price: 100, landed_cost: 140 });

        const [supplier] = await q('SELECT id, name FROM suppliers');
        p.supplier = supplier.id;
        expect(supplier.name).toBe(`${TAG} Traders`);
        const ledger = await q('SELECT supplier_id, type, amount, reference_id, note FROM supplier_ledger ORDER BY id');
        expect(ledger).toEqual([
            { supplier_id: p.supplier, type: 'purchase', amount: 1300, reference_id: p.batch, note: 'Batch Procurement: 2 items + 300 Logistic Cost' },
            { supplier_id: p.supplier, type: 'payment', amount: 400, reference_id: p.batch, note: 'cash at pickup' },
        ]);
        const exps = await q('SELECT category, amount, description, type, reference_id, paid_by FROM expenses ORDER BY id');
        expect(exps).toEqual([
            { category: 'Truck', amount: 300, description: `Batch Logistics: Truck (${p.batch}) [Paid by supplier]`, type: 'landed_logistics', reference_id: p.batch, paid_by: 'supplier' },
            { category: 'Labour', amount: 100, description: `Batch Logistics: Labour (${p.batch}) [Paid by self]`, type: 'landed_logistics', reference_id: p.batch, paid_by: 'self' },
        ]);
        // the catalog trigger records the stock movements as purchases
        const moves = await q(`SELECT product_id, movement_type, reason FROM stock_movements WHERE product_id = ANY($1) AND movement_type = 'purchase' ORDER BY id`, [[p.shirt, p.cap]]);
        expect(moves.map((m) => [m.product_id, m.movement_type, m.reason])).toEqual([[p.shirt, 'purchase', 'procurement'], [p.cap, 'purchase', 'procurement']]);
    });

    test('an existing supplier is reused; no expenses, no payment; array variants; unmatched variant → plain stock', async () => {
        const arr = await product('arr', 0, [{ type: 'Size', value: 'XL', stock: 1 }]);
        const before = (await q('SELECT count(*)::int AS n FROM suppliers'))[0].n;
        const out = await db.addProcurementsBatch({ items: [
            { product_id: arr, variant_name: 'size: xl', quantity: 2, purchase_price: 10, supplier: `${TAG} Traders` },
            { product_id: p.cap, variant_name: 'nope', quantity: 1, purchase_price: 80, supplier: `${TAG} Traders` },
        ] });
        expect(out.count).toBe(2);
        expect((await q('SELECT count(*)::int AS n FROM suppliers'))[0].n).toBe(before);
        expect(await productRow(arr)).toMatchObject({ stock_quantity: 3, variants: [{ type: 'Size', value: 'XL', stock: 3 }], landed_cost: 10 });
        expect(await productRow(p.cap)).toMatchObject({ stock_quantity: 9, landed_cost: 80 });
        const led = await q('SELECT type, amount, note FROM supplier_ledger WHERE reference_id = $1', [out.batchId]);
        expect(led).toEqual([{ type: 'purchase', amount: 20 + 80, note: 'Batch Procurement: 2 items' }]);
    });

    test('a missing product rolls the whole batch back', async () => {
        const before = await q('SELECT (SELECT count(*) FROM stock_procurements)::int AS sp, (SELECT count(*) FROM supplier_ledger)::int AS sl, (SELECT count(*) FROM expenses)::int AS ex');
        const err = jest.spyOn(console, 'error').mockImplementation(() => {});
        await expect(db.addProcurementsBatch({
            items: [{ product_id: p.cap, quantity: 1, purchase_price: 1, supplier: `${TAG} Traders` }, { product_id: 999999999, quantity: 1, purchase_price: 1, supplier: `${TAG} Traders` }],
            expenses: [{ purpose: 'x', amount: 5, paid_by: 'self' }],
        })).rejects.toThrow();
        err.mockRestore();
        const after = await q('SELECT (SELECT count(*) FROM stock_procurements)::int AS sp, (SELECT count(*) FROM supplier_ledger)::int AS sl, (SELECT count(*) FROM expenses)::int AS ex');
        expect(after).toEqual(before);
        expect((await productRow(p.cap)).stock_quantity).toBe(9);
    });
});

describe('single purchase', () => {
    test('adds stock (variant or plain), records the purchase, rolls back on a missing product', async () => {
        const v = await product('single', 1, { items: [{ name: 'Red', stock: 1 }] });
        const out = await db.addProcurement({ product_id: v, variant_name: 'red', quantity: 4, purchase_price: 25, supplier: 'S1', purchase_date: '2026-11-21T00:00:00Z' });
        expect(Object.keys(out)).toEqual(['id']);
        expect(await productRow(v)).toMatchObject({ stock_quantity: 5, variants: { items: [{ name: 'Red', stock: 5 }] } });
        const [rec] = await q('SELECT variant_name, quantity, purchase_price, landed_cost, supplier, batch_id FROM stock_procurements WHERE id = $1', [out.id]);
        expect(rec).toEqual({ variant_name: 'red', quantity: 4, purchase_price: 25, landed_cost: 0, supplier: 'S1', batch_id: null });
        await db.addProcurement({ product_id: v, variant_name: 'blue', quantity: 2, purchase_price: 25, supplier: 'S1' });
        expect((await productRow(v)).stock_quantity).toBe(7);
        await db.addProcurement({ product_id: v, quantity: 1, purchase_price: 25, supplier: 'S1' });
        expect((await productRow(v)).stock_quantity).toBe(8);
        const n = (await q('SELECT count(*)::int AS n FROM stock_procurements'))[0].n;
        await expect(db.addProcurement({ product_id: 999999999, quantity: 1, purchase_price: 1, supplier: 'S1' })).rejects.toThrow(/foreign key/);
        expect((await q('SELECT count(*)::int AS n FROM stock_procurements'))[0].n).toBe(n);
    });

    test('getProcurements (all / one batch, newest first, with product name) and last purchase price', async () => {
        const all = await db.getProcurements();
        expect(all.length).toBe(7);
        expect(all[0]).toHaveProperty('product_name');
        expect(all[0]).toHaveProperty('product_sku');
        const dates = all.map((r) => r.purchase_date.getTime());
        expect([...dates].sort((a, b) => b - a)).toEqual(dates);
        const batch = await db.getProcurements(p.batch);
        expect(batch.map((r) => r.product_name).sort()).toEqual([`${TAG}_cap`, `${TAG}_shirt`]);
    });

    test('batch list (newest first, totals; purchases without a batch not listed) and last purchase price', async () => {
        const batches = await db.getProcurementBatches();
        expect(batches).toHaveLength(2);
        expect(Object.keys(batches[0])).toEqual(['batch_id', 'supplier', 'date', 'total_qty', 'total_investment', 'total_landed_investment', 'item_count']);
        expect(batches[0]).toMatchObject({ supplier: `${TAG} Traders`, total_qty: 3, total_investment: 100, total_landed_investment: 100, item_count: 2 });
        expect(batches[1]).toEqual({
            batch_id: p.batch, supplier: `${TAG} Traders`, date: new Date('2026-11-20T10:00:00Z'),
            total_qty: 15, total_investment: 1000, total_landed_investment: 1400, item_count: 2,
        });

        expect(await db.getLastPurchasePrice(p.shirt, ' m ')).toBe(50);
        expect(await db.getLastPurchasePrice(p.cap, null)).toBe(100); // the 'nope' purchase (80) has a variant
        expect(await db.getLastPurchasePrice(p.cap, undefined)).toBe(100);
        expect(await db.getLastPurchasePrice(p.cap, 'nope')).toBe(80);
        expect(await db.getLastPurchasePrice(p.shirt, 'XXL')).toBeNull();
    });
});

describe('suppliers', () => {
    test('add, list with totals and balance, ledger newest first', async () => {
        const { id } = await db.addSupplier({ name: `${TAG} Alpha`, phone: '017' });
        expect(typeof id).toBe('number');
        const list = await db.getSuppliers();
        expect(list.map((s) => s.name)).toEqual([`${TAG} Alpha`, `${TAG} Traders`]);
        expect(list[0]).toMatchObject({ phone: '017', address: null, total_purchased: 0, total_paid: 0, balance: 0 });
        expect(list[1]).toMatchObject({ total_purchased: 1400, total_paid: 400, balance: 1000 });
        const ledger = await db.getSupplierLedger(p.supplier);
        // newest date first: the second batch (today), then the first batch's payment and purchase (same date, higher id first)
        expect(ledger.map((r) => r.type)).toEqual(['purchase', 'payment', 'purchase']);
        expect(await db.getSupplierLedger(999999999)).toEqual([]);
    });

    test('manual payment (type payment, generated reference and note)', async () => {
        const out = await db.addSupplierPayment({ supplier_id: p.supplier, amount: 100 });
        expect(Object.keys(out)).toEqual(['id']);
        const [row] = await q('SELECT type, amount, reference_id, note, date FROM supplier_ledger WHERE id = $1', [out.id]);
        expect(row).toMatchObject({ type: 'payment', amount: 100, note: 'Manual Payment' });
        expect(row.reference_id).toMatch(/^PAY-\d+$/);
        expect(row.date).toBeInstanceOf(Date);
        const { id } = await db.addSupplierPayment({ supplier_id: p.supplier, amount: 5, reference_id: 'R9', note: 'n', date: '2026-11-22T00:00:00Z' });
        expect((await q('SELECT reference_id, note, date FROM supplier_ledger WHERE id = $1', [id]))[0]).toEqual({ reference_id: 'R9', note: 'n', date: new Date('2026-11-22T00:00:00Z') });
    });

    test('open batches: money still due, newest first, with balance (manual payments are not batches)', async () => {
        const open = await db.getSupplierBatches(p.supplier);
        expect(open).toHaveLength(2);
        expect(Object.keys(open[0])).toEqual(['reference_id', 'date', 'note', 'total_due', 'total_paid', 'balance']);
        expect(open[0]).toMatchObject({ total_due: 100, total_paid: 0, balance: 100, note: 'Batch Procurement: 2 items' });
        expect(open[1]).toMatchObject({ reference_id: p.batch, total_due: 1300, total_paid: 400, balance: 900 });
        // paying a batch in full removes it from the list
        await db.addSupplierPayment({ supplier_id: p.supplier, amount: 100, reference_id: open[0].reference_id });
        expect((await db.getSupplierBatches(p.supplier)).map((b) => b.reference_id)).toEqual([p.batch]);
        expect(await db.getSupplierBatches(999999999)).toEqual([]);
    });
});

describe('expenses and finance overview', () => {
    test('add, list (all / dated), batch expenses, delete', async () => {
        const { id: rent } = await db.addExpense({ category: 'Rent', amount: 200, description: 'shop', date: '2026-11-25T12:00:00Z' });
        const { id: tea } = await db.addExpense({ category: 'Tea', amount: 50, description: 'x', type: 'direct', reference_id: 'R1', date: '2026-10-01T12:00:00Z' });
        const all = await db.getExpenses();
        expect(all.map((e) => e.category).sort()).toEqual(['Labour', 'Rent', 'Tea', 'Truck']);
        expect(all[0]).toMatchObject({ id: rent, category: 'Rent', amount: 200, type: 'indirect', reference_id: null, paid_by: 'admin' });
        const nov = await db.getExpenses('2026-11-01', '2026-11-30');
        expect(nov[0].id).toBe(rent);
        expect(nov.map((e) => e.category).sort()).toEqual(['Labour', 'Rent', 'Truck']);
        // the end date counts as a whole day (Rent is at noon on the 25th)
        expect((await db.getExpenses('2026-11-25', '2026-11-25')).map((e) => e.id)).toEqual([rent]);
        // date text that is not YYYY-MM-DD is refused, never put into the SQL
        await expect(db.getExpenses("2026-11-01' OR '1'='1", '2026-11-30')).rejects.toThrow(/Invalid date/);
        await expect(db.getExpenses('2026-11-01', '2026-11-30; DROP TABLE expenses')).rejects.toThrow(/Invalid date/);
        expect((await db.getBatchExpenses(p.batch)).map((e) => e.category).sort()).toEqual(['Labour', 'Truck']);
        expect(await db.deleteExpense(tea)).toEqual({ success: true });
        expect(await db.deleteExpense(tea)).toEqual({ success: true });
    });

    test('getFinanceOverview: revenue, cash, COGS from average landed cost, profit, tax, spend (exact)', async () => {
        const items = [{ product_id: p.shirt, variant: ' m ', quantity: 2 }, { product_id: p.cap, quantity: 1 }];
        await q(`INSERT INTO orders (customer_number, status, total_amount, amount_paid, items, created_at) VALUES
                    ('8801788000990', 'delivered', 1000, 600, $1, '2026-11-26T10:00:00Z'),
                    ('8801788000990', 'cancelled', 5000, 0, $1, '2026-11-26T10:00:00Z')`, [JSON.stringify(items)]);
        const out = await db.getFinanceOverview();
        // average landed cost: shirt ' m ' 700/10 = 70; cap (base) 700/5 = 140 ('nope' is a key of its own)
        const cogs = 70 * 2 + 140 * 1;
        const expenses = 200; // rent only: batch logistics are part of landed cost
        expect(Object.keys(out)).toEqual(['totalRevenue', 'realizedCash', 'totalCOGS', 'grossProfit', 'totalExpenses', 'netProfit', 'taxLiability', 'burnRate', 'inventoryValue', 'totalStockItems', 'periodBaseSpend', 'periodLandedSpend', 'orderCount']);
        expect(out).toMatchObject({
            totalRevenue: 1000, realizedCash: 600, totalCOGS: cogs, grossProfit: 1000 - cogs, totalExpenses: expenses,
            netProfit: 1000 - cogs - expenses, taxLiability: (1000 - cogs - expenses) * 0.15,
            orderCount: 1,
        });
        // inventory: products in stock at landed cost (the whole catalog; other suites may add products)
        const [inv] = await q('SELECT SUM(stock_quantity * landed_cost) AS v, SUM(stock_quantity) AS n FROM intelligent_product_catalog WHERE stock_quantity > 0');
        expect(out.inventoryValue).toBe(inv.v);
        expect(out.totalStockItems).toBe(inv.n);
        expect(out.inventoryValue).toBeGreaterThanOrEqual(13 * 70 + 9 * 80 + 3 * 10);
        // burn rate: all non-logistics expenses (rent 200) per day since the first one
        const days = Math.max(1, (Date.now() - new Date('2026-11-25T12:00:00Z').getTime()) / 86400000);
        expect(out.burnRate).toBeCloseTo(200 / days, 2);
        // purchase spend (all time): goods 500+500+20+80+100+50+25; landed 700+700+20+80 (single purchases have none)
        expect(out).toMatchObject({ periodBaseSpend: 1275, periodLandedSpend: 1500 });

        const ranged = await db.getFinanceOverview('2026-11-26', '2026-11-26');
        expect(ranged).toMatchObject({ totalRevenue: 1000, orderCount: 1, totalExpenses: 0, periodBaseSpend: 0, periodLandedSpend: 0 });
        // the first batch (20th) and the first single purchase (21st); rent (25th) is outside
        const firstDays = await db.getFinanceOverview('2026-11-20', '2026-11-21');
        expect(firstDays).toMatchObject({ totalRevenue: 0, totalExpenses: 0, periodBaseSpend: 1000 + 100, periodLandedSpend: 1400 });
        await expect(db.getFinanceOverview("2026-11-01' OR '1'='1", '2026-11-30')).rejects.toThrow(/Invalid date/);
        const empty = await db.getFinanceOverview('2020-01-01', '2020-01-02');
        expect(empty).toMatchObject({ totalRevenue: 0, realizedCash: 0, totalCOGS: 0, totalExpenses: 0, netProfit: 0, taxLiability: 0, orderCount: 0 });
    });
});
