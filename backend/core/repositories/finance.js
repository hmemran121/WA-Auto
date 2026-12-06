'use strict';
/**
 * Procurement & finance (B-4.3): stock purchases (single and batch, with landed cost and variant stock),
 * suppliers and their ledger, expenses and the finance overview. Ported 1:1 from db.js (same names, same
 * result shapes and sums; db.js re-exports). Purchases run in one transaction and label the stock movement
 * the catalog trigger records ('purchase' / 'procurement').
 *
 * Date ranges are whole days (YYYY-MM-DD, start 00:00:00 to end 23:59:59), sent as query parameters; any
 * other date text is refused.
 */
const { one, many, changes, withTransaction } = require('./base');
const { parseJson } = require('../../utils/json');

const emitLog = (msg) => { if (global.io) global.io.emit('procurement_log', msg); };

/** True when a stored variant is the one named in a purchase (name, value, type or "type: value"). */
const variantMatches = (v, variantName) => {
    const dbVName = String(v.name || v.value || v.type || '').trim().toLowerCase();
    const inputVName = String(variantName).trim().toLowerCase();
    const altVName = (`${String(v.type || '')}: ${String(v.value || '')}`).trim().toLowerCase();
    return dbVName === inputVName || altVName === inputVName
        || String(v.value || '').trim().toLowerCase() === inputVName || String(v.type || '').trim().toLowerCase() === inputVName;
};

/**
 * A YYYY-MM-DD range as query parameters [start 00:00:00, end 23:59:59]; null when either end is missing.
 * Any other text throws, so a date can never change the SQL.
 */
const dayRange = (startDate, endDate) => {
    if (!(startDate && endDate)) return null;
    for (const d of [startDate, endDate]) {
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(d))) throw new Error(`Invalid date: ${d} (expected YYYY-MM-DD)`);
    }
    return [`${startDate} 00:00:00`, `${endDate} 23:59:59`];
};

const LABEL_PURCHASE = "SELECT set_config('app.stock_movement', 'purchase', true), set_config('app.stock_reason', 'procurement', true)";

// ── Purchases ───────────────────────────────────────────────────────────────

/** Purchases (all, or one batch), newest first, with the product's name and SKU. */
const getProcurements = (batchId = null) => many(
    `SELECT p.*, c.name AS product_name, c.sku AS product_sku
       FROM stock_procurements p
       JOIN intelligent_product_catalog c ON p.product_id = c.id
      ${batchId ? 'WHERE p.batch_id = $1' : ''}
      ORDER BY p.purchase_date DESC`,
    batchId ? [batchId] : [],
);

/** Purchase batches (purchases without a batch are not listed) with totals, newest first. */
const getProcurementBatches = () => many(
    `SELECT batch_id, MAX(supplier) as supplier, MAX(purchase_date) as date,
            SUM(quantity) as total_qty,
            SUM(quantity * purchase_price) as total_investment,
            SUM(quantity * landed_cost) as total_landed_investment,
            COUNT(id)::int as item_count
       FROM stock_procurements
      WHERE batch_id IS NOT NULL
      GROUP BY batch_id
      ORDER BY date DESC`,
);

/**
 * One purchase: records it and adds the quantity to the product (to the matching variant, the product's
 * stock then being the sum of its variants; otherwise to the product's stock). One transaction.
 */
const addProcurement = (data) => withTransaction(async (ctx) => {
    const inserted = await one(
        `INSERT INTO stock_procurements (product_id, variant_name, quantity, purchase_price, supplier, purchase_date)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [data.product_id, data.variant_name || null, data.quantity, data.purchase_price, data.supplier, data.purchase_date || new Date().toISOString()],
        ctx,
    );
    const procurementId = inserted.id;
    const product = await one('SELECT stock_quantity, variants FROM intelligent_product_catalog WHERE id = $1', [data.product_id], ctx);
    if (!product) throw new Error('Product not found');

    let sql = '';
    let params = [];
    if (data.variant_name && product.variants) {
        const variantsObj = parseJson(product.variants);
        let items = variantsObj.items || [];
        let updated = false;
        items = items.map((v) => {
            if (variantMatches(v, data.variant_name)) {
                const oldVStock = parseFloat(v.stock) || 0;
                v.stock = oldVStock + parseFloat(data.quantity);
                updated = true;
                const logMsg = `[Procurement Log] Single Entry - Match Found: "${v.name || v.type || v.value}" (${oldVStock} -> ${v.stock})`;
                emitLog(logMsg);
                console.log(logMsg);
            }
            return v;
        });
        if (!updated) {
            const availNames = items.map((v) => `(Name: "${v.name}", Type: "${v.type}", Value: "${v.value}")`).join(', ');
            const logMsg = `[Procurement Log] ❌ NO MATCH for "${data.variant_name}". Available in DB: [${availNames}]`;
            emitLog(logMsg);
            console.warn(logMsg);
        } else {
            variantsObj.items = items;
            const totalFromVariants = items.reduce((sum, v) => sum + (parseFloat(v.stock) || 0), 0);
            sql = 'UPDATE intelligent_product_catalog SET stock_quantity = $1, variants = $2 WHERE id = $3';
            params = [totalFromVariants, JSON.stringify(variantsObj), data.product_id];
        }
    }
    if (!sql) {
        sql = 'UPDATE intelligent_product_catalog SET stock_quantity = stock_quantity + $1 WHERE id = $2';
        params = [data.quantity, data.product_id];
    }
    await many(LABEL_PURCHASE, [], ctx);
    await changes(sql, params, ctx);
    return { id: procurementId };
});

/**
 * A purchase batch from one supplier, in one transaction:
 * - the supplier (created when new) is credited the goods plus the logistics the supplier paid, and a spot
 *   payment is recorded when given;
 * - every logistics expense is saved as 'landed_logistics' (for the batch manifest);
 * - each item is recorded with its landed cost: (item value + its share of all logistics by value) / qty;
 * - each product gets the stock (matching variant, or the product), the purchase price and the landed cost.
 * Resolves { success, count, batchId }.
 */
const addProcurementsBatch = async ({ items, expenses = [], payment = null } = {}) => {
    const totalProductCost = items.reduce((acc, i) => acc + (parseFloat(i.quantity) * parseFloat(i.purchase_price)), 0);
    const supplierPaidExpenses = (expenses || []).filter((e) => e.paid_by === 'supplier').reduce((acc, e) => acc + (parseFloat(e.amount) || 0), 0);
    const totalSupplierCredit = totalProductCost + supplierPaidExpenses;
    const supplierName = items[0].supplier;
    const date = items[0].purchase_date || new Date().toISOString();

    const result = await withTransaction(async (ctx) => {
        const existing = await one('SELECT id FROM suppliers WHERE name = $1', [supplierName], ctx);
        const supplierId = existing ? existing.id : (await one('INSERT INTO suppliers (name) VALUES ($1) RETURNING id', [supplierName], ctx)).id;
        const batchId = `BATCH-${Date.now()}`;

        const ledgerNote = `Batch Procurement: ${items.length} items${supplierPaidExpenses > 0 ? ` + ${supplierPaidExpenses} Logistic Cost` : ''}`;
        await changes(
            `INSERT INTO supplier_ledger (supplier_id, type, amount, reference_id, note, date) VALUES ($1, 'purchase', $2, $3, $4, $5)`,
            [supplierId, totalSupplierCredit, batchId, ledgerNote, date],
            ctx,
        );
        if (payment && payment.amount && parseFloat(payment.amount) > 0) {
            await changes(
                `INSERT INTO supplier_ledger (supplier_id, type, amount, reference_id, note, date) VALUES ($1, 'payment', $2, $3, $4, $5)`,
                [supplierId, parseFloat(payment.amount), batchId, payment.note || 'Spot Payment', date],
                ctx,
            );
        }

        const totalBatchValue = items.reduce((acc, item) => acc + (parseFloat(item.quantity) * parseFloat(item.purchase_price)), 0);
        const totalExpenses = (expenses || []).reduce((acc, exp) => acc + (parseFloat(exp.amount) || 0), 0);

        for (const exp of (expenses || [])) {
            await changes(
                `INSERT INTO expenses (category, amount, description, type, reference_id, expense_date, paid_by)
                 VALUES ($1, $2, $3, 'landed_logistics', $4, $5, $6)`,
                [exp.purpose || 'Logistics', exp.amount, `Batch Logistics: ${exp.purpose} (${batchId}) [Paid by ${exp.paid_by}]`, batchId, date, exp.paid_by || 'self'],
                ctx,
            );
        }

        for (let index = 0; index < items.length; index++) {
            const data = items[index];
            const itemQty = parseFloat(data.quantity);
            const itemPrice = parseFloat(data.purchase_price);
            const itemValue = itemQty * itemPrice;
            // Logistics shared by value (by count when the batch has no value)
            const expenseShare = totalBatchValue > 0 ? (itemValue / totalBatchValue) * totalExpenses : (totalExpenses / items.length);
            const unitLandedCost = (itemValue + expenseShare) / itemQty;

            await changes(
                `INSERT INTO stock_procurements (product_id, variant_name, quantity, purchase_price, landed_cost, supplier, purchase_date, batch_id)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [data.product_id, data.variant_name || null, data.quantity, data.purchase_price, unitLandedCost, supplierName, date, batchId],
                ctx,
            );
            const product = await one('SELECT stock_quantity, variants FROM intelligent_product_catalog WHERE id = $1', [data.product_id], ctx);
            if (!product) throw new Error(`Product not found: ${data.product_id}`);

            let sql = '';
            let params = [];
            let finalStock = (parseFloat(product.stock_quantity) || 0) + itemQty;
            console.log(`[BatchProcurement] Item ${index + 1}: Processing product ${data.product_id}`);
            console.log(`[BatchProcurement] Input Variant: "${data.variant_name}", Qty: ${itemQty}`);

            if (data.variant_name && product.variants) {
                try {
                    let variantsObj = parseJson(product.variants);
                    let vItems = Array.isArray(variantsObj) ? variantsObj : (variantsObj.items || []);
                    let matched = false;
                    console.log(`[BatchProcurement] Found ${vItems.length} variants in DB for this product.`);
                    vItems = vItems.map((v) => {
                        if (variantMatches(v, data.variant_name)) {
                            const oldVStock = parseFloat(v.stock) || 0;
                            v.stock = oldVStock + itemQty;
                            matched = true;
                            const logMsg = `[Procurement Log] Batch Entry - Match Found: "${v.name || v.type || v.value}": ${oldVStock} -> ${v.stock}`;
                            emitLog(logMsg);
                            console.log(logMsg);
                        }
                        return v;
                    });
                    if (matched) {
                        if (Array.isArray(variantsObj)) variantsObj = vItems; else variantsObj.items = vItems;
                        finalStock = vItems.reduce((sum, v) => sum + (parseFloat(v.stock) || 0), 0);
                        sql = 'UPDATE intelligent_product_catalog SET stock_quantity = $1, variants = $2, purchase_price = $3, landed_cost = $4 WHERE id = $5';
                        params = [finalStock, JSON.stringify(variantsObj), itemPrice, unitLandedCost, data.product_id];
                        console.log(`[BatchProcurement] SYNC: Recalculated total stock from variants: ${finalStock}`);
                    } else {
                        const availNames = vItems.map((v) => `(Name: "${v.name}", Type: "${v.type}", Value: "${v.value}")`).join(', ');
                        const logMsg = `[Procurement Log] ❌ BATCH NO MATCH for "${data.variant_name}". Available in DB: [${availNames}]`;
                        emitLog(logMsg);
                        console.warn(logMsg);
                    }
                } catch (e) {
                    console.error('[BatchProcurement] Variant parse error', e);
                }
            }
            if (!sql) {
                sql = 'UPDATE intelligent_product_catalog SET stock_quantity = $1, purchase_price = $2, landed_cost = $3 WHERE id = $4';
                params = [finalStock, itemPrice, unitLandedCost, data.product_id];
                console.log(`[BatchProcurement] GLOBAL UPDATE ONLY: New stock: ${finalStock}`);
            }

            await many(LABEL_PURCHASE, [], ctx);
            try {
                await changes(sql, params, ctx);
            } catch (err) {
                console.error('[BatchProcurement] DB Update Error', err);
                throw err;
            }
        }
        return { success: true, count: items.length, batchId };
    });

    console.log(`[BatchProcurement] TRANSACTION COMMITTED. Total items processed: ${items.length}`);
    if (global.io) global.io.emit('intelligent_products_changed');
    return result;
};

/** A supplier's batches with money still due, newest first, each with its balance. */
const getSupplierBatches = async (supplierId) => {
    const rows = await many(
        `SELECT reference_id,
                MAX(date) as date,
                MAX(note) as note,
                SUM(CASE WHEN type = 'purchase' THEN amount ELSE 0 END) as total_due,
                SUM(CASE WHEN type = 'payment' THEN amount ELSE 0 END) as total_paid
           FROM supplier_ledger
          WHERE supplier_id = $1 AND reference_id LIKE 'BATCH-%'
          GROUP BY reference_id
         HAVING SUM(CASE WHEN type = 'purchase' THEN amount ELSE 0 END) > SUM(CASE WHEN type = 'payment' THEN amount ELSE 0 END)
          ORDER BY date DESC`,
        [supplierId],
    );
    return rows.map((r) => ({ ...r, balance: r.total_due - r.total_paid }));
};

/** The last purchase price of a product / variant (null variant = purchases without a variant); null if none. */
const getLastPurchasePrice = async (productId, variantName) => {
    const row = await one(
        `SELECT purchase_price
           FROM stock_procurements
          WHERE product_id = $1 AND variant_name IS NOT DISTINCT FROM $2::text
          ORDER BY purchase_date DESC, id DESC LIMIT 1`,
        [productId, variantName ?? null],
    );
    return row ? row.purchase_price : null;
};

// ── Finance overview ────────────────────────────────────────────────────────

/**
 * Revenue, cash received, COGS (average landed cost, else purchase cost, per product / variant, all time),
 * gross and net profit, tax (15% of a positive net profit), expenses (without batch logistics), burn rate,
 * inventory value and stock (products in stock, at landed cost) and purchase spend. Optional date range
 * (YYYY-MM-DD, whole days) for orders, expenses and purchase spend.
 */
const getFinanceOverview = async (startDate = null, endDate = null) => {
    const range = dayRange(startDate, endDate);
    const params = range || [];
    const between = (col) => (range ? `AND ${col} BETWEEN $1 AND $2` : '');

    const orders = await many(`SELECT items, total_amount, amount_paid, payment_status, status FROM orders WHERE status != 'cancelled' ${between('created_at')}`, params);
    const costs = await many(
        `SELECT product_id, variant_name,
                SUM(quantity * purchase_price) as total_purchase,
                SUM(quantity * landed_cost) as total_landed,
                SUM(quantity) as total_qty
           FROM stock_procurements
          GROUP BY product_id, variant_name`,
    );
    const costMap = {};
    costs.forEach((c) => {
        const key = `${c.product_id}:${c.variant_name || 'base'}`;
        const bestCost = (parseFloat(c.total_landed) || 0) > 0 ? c.total_landed : c.total_purchase;
        costMap[key] = c.total_qty > 0 ? (bestCost / c.total_qty) : 0;
    });
    const expenseData = await one(`SELECT SUM(amount) as total FROM expenses WHERE type != 'landed_logistics' ${between('expense_date')}`, params);
    const burner = await one("SELECT SUM(amount) as all_time_expenses, MIN(expense_date) as first_date FROM expenses WHERE type != 'landed_logistics'");
    const invData = await one('SELECT SUM(stock_quantity * landed_cost) as total_value, SUM(stock_quantity) as total_qty FROM intelligent_product_catalog WHERE stock_quantity > 0');
    const auditData = await one(
        `SELECT SUM(quantity * purchase_price) as base_spend, SUM(quantity * landed_cost) as landed_spend
           FROM stock_procurements
          WHERE 1=1 ${between('purchase_date')}`,
        params,
    );

    let totalRevenue = 0;
    let realizedCash = 0;
    let totalCOGS = 0;
    orders.forEach((order) => {
        totalRevenue += parseFloat(order.total_amount?.toString().replace(/[^0-9.]/g, '')) || 0;
        realizedCash += parseFloat(order.amount_paid) || 0;
        try {
            parseJson(order.items, []).forEach((item) => {
                const variantKey = item.variant ? `${item.product_id}:${item.variant}` : `${item.product_id}:base`;
                const avgCost = costMap[variantKey] || costMap[`${item.product_id}:base`] || 0;
                totalCOGS += (avgCost * (item.quantity || 1));
            });
        } catch (e) { console.error('Order items parse error', e); }
    });

    const totalExpenses = expenseData.total || 0;
    const grossProfit = totalRevenue - totalCOGS;
    const netProfit = grossProfit - totalExpenses;
    const taxLiability = netProfit > 0 ? (netProfit * 0.15) : 0;
    let burnRate = 0;
    if (burner.first_date) {
        const days = Math.max(1, (new Date().getTime() - new Date(burner.first_date).getTime()) / (1000 * 3600 * 24));
        burnRate = (burner.all_time_expenses || 0) / days;
    }
    return {
        totalRevenue,
        realizedCash,
        totalCOGS,
        grossProfit,
        totalExpenses,
        netProfit,
        taxLiability,
        burnRate,
        inventoryValue: invData.total_value || 0,
        totalStockItems: invData.total_qty || 0,
        periodBaseSpend: auditData.base_spend || 0,
        periodLandedSpend: auditData.landed_spend || 0,
        orderCount: orders.length,
    };
};

// ── Suppliers ───────────────────────────────────────────────────────────────

/** Suppliers by name with what was bought, paid and is still owed. */
const getSuppliers = async () => (await many(
    `SELECT s.*,
            COALESCE((SELECT SUM(amount) FROM supplier_ledger WHERE supplier_id = s.id AND type = 'purchase'), 0) as total_purchased,
            COALESCE((SELECT SUM(amount) FROM supplier_ledger WHERE supplier_id = s.id AND type = 'payment'), 0) as total_paid
       FROM suppliers s
      ORDER BY s.name ASC`,
)).map((r) => ({ ...r, balance: r.total_purchased - r.total_paid }));

const getSupplierLedger = (supplierId) => many('SELECT * FROM supplier_ledger WHERE supplier_id = $1 ORDER BY date DESC, id DESC', [supplierId]);

/** A manual payment to a supplier. Resolves { id }. */
const addSupplierPayment = async (data) => {
    const row = await one(
        `INSERT INTO supplier_ledger (supplier_id, type, amount, reference_id, note, date) VALUES ($1, 'payment', $2, $3, $4, $5) RETURNING id`,
        [data.supplier_id, data.amount, data.reference_id || `PAY-${Date.now()}`, data.note || 'Manual Payment', data.date || new Date().toISOString()],
    );
    return { id: row.id };
};

const addSupplier = async (data) => {
    const row = await one('INSERT INTO suppliers (name, phone, address) VALUES ($1, $2, $3) RETURNING id', [data.name, data.phone || null, data.address || null]);
    return { id: row.id };
};

// ── Expenses ────────────────────────────────────────────────────────────────

/** Expenses, newest first, optionally between two dates (YYYY-MM-DD, whole days). */
const getExpenses = async (startDate = null, endDate = null) => {
    const range = dayRange(startDate, endDate);
    return range
        ? many('SELECT * FROM expenses WHERE expense_date BETWEEN $1 AND $2 ORDER BY expense_date DESC', range)
        : many('SELECT * FROM expenses ORDER BY expense_date DESC');
};

const getBatchExpenses = (batchId) => many('SELECT * FROM expenses WHERE reference_id = $1 ORDER BY expense_date DESC', [batchId]);

const addExpense = async (data) => {
    const row = await one(
        'INSERT INTO expenses (category, amount, description, type, reference_id, expense_date) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
        [data.category, data.amount, data.description, data.type || 'indirect', data.reference_id || null, data.date || new Date().toISOString()],
    );
    return { id: row.id };
};

const deleteExpense = async (id) => {
    await changes('DELETE FROM expenses WHERE id = $1', [id]);
    return { success: true };
};

module.exports = {
    getProcurements,
    getProcurementBatches,
    addProcurement,
    addProcurementsBatch,
    getSupplierBatches,
    getLastPurchasePrice,
    getFinanceOverview,
    getSuppliers,
    getSupplierLedger,
    addSupplierPayment,
    addSupplier,
    getExpenses,
    getBatchExpenses,
    addExpense,
    deleteExpense,
};
