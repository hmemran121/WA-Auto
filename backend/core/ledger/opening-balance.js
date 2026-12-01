/**
 * opening-balance.js — Phase B-1 opening-balance reconcile (READ ONLY).
 *
 * Computes, from the current order/customer/catalog tables, the opening balance each customer would
 * get in customer_ledger_entries and the opening stock per product/variant, and flags every place
 * where the existing data disagrees with itself. Nothing is written: the loader runs inside a
 * READ ONLY transaction that is rolled back.
 *
 * How debt is held TODAY (see server.js POST /api/oms/orders, PATCH /status, fish /orders/create):
 *   - customers.previous_due holds debt of DELIVERED orders (added at delivery, reduced by payments).
 *   - an open (not delivered/cancelled/returned/merged) order holds its own balance
 *     (total_amount - amount_paid); its total_amount also contains carried debt (due_added) taken
 *     from older orders, which are then flagged is_debt_transferred = 1 and previous_due reset to 0.
 *   => customer owes = previous_due + SUM(balance of open orders that were NOT transferred).
 *
 * That sum is the PROPOSED OPENING BALANCE. The flags show where the data breaks that model.
 */
'use strict';

const CLOSED = new Set(['delivered', 'cancelled', 'returned', 'merged']);
const EPS = 0.009;

const num = (v) => {
    if (v === null || v === undefined || v === '') return 0;
    const n = typeof v === 'number' ? v : parseFloat(String(v).replace(/[^0-9.-]/g, ''));
    return Number.isFinite(n) ? n : 0;
};
const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;

/** Expands "5,7-44" into a Set of ids. */
const parseIdList = (spec) => {
    const out = new Set();
    String(spec || '').split(',').map((s) => s.trim()).filter(Boolean).forEach((part) => {
        const m = part.match(/^(\d+)(?:-(\d+))?$/);
        if (!m) throw new Error(`Bad id list part "${part}"`);
        const a = Number(m[1]);
        const b = m[2] ? Number(m[2]) : a;
        for (let i = Math.min(a, b); i <= Math.max(a, b); i++) out.add(i);
    });
    return out;
};

const FLAG_INFO = {
    NEGATIVE_PROFILE_DUE: 'customers.previous_due is below zero (credit) — confirm it is a real credit.',
    DOUBLE_COUNT_SUSPECT: 'An open order carries old debt (due_added > 0) while previous_due is also > 0: the same debt may be counted twice (fish orders write both).',
    MULTIPLE_OPEN_ORDERS: 'More than one open, non-transferred order: today\'s UI shows only the latest one, so the screen under-reports.',
    UI_DIFFERS: 'The balance the UI shows today differs from the proposed opening balance.',
    PROFILE_VS_HISTORY: 'previous_due differs from the sum of unpaid delivered (non-transferred) orders — manual edits, cancellations or fish overwrites changed it.',
    OVERPAID_ORDER: 'An order has amount_paid above its total (customer credit hidden on the order).',
    PAYMENTS_MISMATCH: 'orders.amount_paid differs from the sum of its order_payments rows.',
    PAYMENT_STATUS_MISMATCH: 'payment_status does not match total/paid.',
    BROKEN_CHAIN: 'A debt-transferred order points to a missing order, a cycle, or a cancelled successor — its debt may be lost.',
    NO_CUSTOMER_ROW: 'Orders exist for a number with no customers row.',
};

const STOCK_FLAG_INFO = {
    NEGATIVE_STOCK: 'Stock is below zero (allowed by policy, but the opening snapshot will carry it).',
    VARIANT_SUM_MISMATCH: 'Variant stock does not add up to the product stock_quantity.',
};

const expectedPaymentStatus = (total, paid) => (paid >= total - EPS && total > 0 ? 'paid' : (paid > EPS ? 'partial' : 'pending'));

/** Follows debt_source_order_id from a transferred order. Returns { headId, problem }. */
const followChain = (order, byId) => {
    const seen = new Set([order.id]);
    let cur = order;
    for (let hop = 0; hop < 100; hop++) {
        const nextId = cur.debt_source_order_id;
        if (!nextId) return { headId: null, problem: `order #${cur.id} is transferred but has no successor` };
        if (seen.has(nextId)) return { headId: null, problem: `cycle at order #${nextId}` };
        const next = byId.get(nextId);
        if (!next) return { headId: null, problem: `successor #${nextId} does not exist` };
        seen.add(nextId);
        if (Number(next.is_debt_transferred) === 1 && next.debt_source_order_id && next.status !== 'cancelled') { cur = next; continue; }
        if (next.status === 'cancelled' || next.status === 'returned') {
            return { headId: next.id, problem: `successor #${next.id} is ${next.status}` };
        }
        return { headId: next.id, problem: null };
    }
    return { headId: null, problem: 'chain longer than 100 hops' };
};

/**
 * Pure computation (unit-tested).
 * @param {{customers:object[], orders:object[], paymentSums:Map<number,number>|object, products:object[]}} snap
 * @param {{excludeOrderIds?:Set<number>}} [opts]
 */
const computeReconcile = (snap, { excludeOrderIds = new Set() } = {}) => {
    const paymentSums = snap.paymentSums instanceof Map ? snap.paymentSums : new Map(Object.entries(snap.paymentSums || {}).map(([k, v]) => [Number(k), v]));
    const orders = snap.orders.filter((o) => !excludeOrderIds.has(Number(o.id))).map((o) => ({ ...o, id: Number(o.id) }));
    const byId = new Map(orders.map((o) => [o.id, o]));
    const ordersByNumber = new Map();
    orders.forEach((o) => {
        if (!ordersByNumber.has(o.customer_number)) ordersByNumber.set(o.customer_number, []);
        ordersByNumber.get(o.customer_number).push(o);
    });

    const orderIssues = [];
    const addOrderIssue = (o, code, detail) => orderIssues.push({ order_id: o.id, customer_number: o.customer_number, status: o.status, code, detail });

    orders.forEach((o) => {
        const total = num(o.total_amount);
        const paid = num(o.amount_paid);
        if (paid > total + EPS && !['cancelled', 'merged', 'returned'].includes(o.status)) {
            addOrderIssue(o, 'OVERPAID_ORDER', `paid ${r2(paid)} > total ${r2(total)}`);
        }
        if (snap.paymentsLoaded !== false) {
            const sum = num(paymentSums.get(o.id));
            if (Math.abs(sum - paid) > EPS) addOrderIssue(o, 'PAYMENTS_MISMATCH', `amount_paid ${r2(paid)} vs payments ${r2(sum)}`);
        }
        if (!['cancelled', 'merged', 'returned'].includes(o.status)) {
            const exp = expectedPaymentStatus(total, paid);
            if ((o.payment_status || 'pending') !== exp) addOrderIssue(o, 'PAYMENT_STATUS_MISMATCH', `${o.payment_status} (expected ${exp})`);
        }
        if (Number(o.is_debt_transferred) === 1 && o.status !== 'cancelled') {
            const { problem } = followChain(o, byId);
            if (problem && total - paid > EPS) addOrderIssue(o, 'BROKEN_CHAIN', `${problem}; unpaid ${r2(total - paid)}`);
        }
    });

    const customerRows = [];
    const numbers = new Set([...snap.customers.map((c) => c.number), ...ordersByNumber.keys()]);
    const custByNumber = new Map(snap.customers.map((c) => [c.number, c]));

    numbers.forEach((number) => {
        const cust = custByNumber.get(number);
        const list = (ordersByNumber.get(number) || []).slice().sort((a, b) => b.id - a.id);
        const profileDue = r2(num(cust && cust.previous_due));
        const openOwn = list.filter((o) => !CLOSED.has(o.status) && Number(o.is_debt_transferred) !== 1);
        const openBalance = r2(openOwn.reduce((s, o) => s + (num(o.total_amount) - num(o.amount_paid)), 0));
        const proposed = r2(profileDue + openBalance);

        // What the UI shows today (GET /api/customers): previous_due + max(0, balance of the newest active order)
        const latestActive = list.find((o) => !['cancelled', 'delivered', 'merged'].includes(o.status));
        const uiShown = r2(profileDue + (latestActive ? Math.max(0, num(latestActive.total_amount) - num(latestActive.amount_paid)) : 0));

        const historyProfile = r2(list
            .filter((o) => o.status === 'delivered' && Number(o.is_debt_transferred) !== 1)
            .reduce((s, o) => s + Math.max(0, num(o.total_amount) - num(o.amount_paid)), 0));

        const flags = [];
        if (!cust) flags.push('NO_CUSTOMER_ROW');
        if (profileDue < -EPS) flags.push('NEGATIVE_PROFILE_DUE');
        if (profileDue > EPS && openOwn.some((o) => num(o.due_added) > EPS)) flags.push('DOUBLE_COUNT_SUSPECT');
        if (openOwn.length > 1) flags.push('MULTIPLE_OPEN_ORDERS');
        if (Math.abs(uiShown - proposed) > EPS) flags.push('UI_DIFFERS');
        if (Math.abs(historyProfile - profileDue) > EPS) flags.push('PROFILE_VS_HISTORY');
        const issues = orderIssues.filter((i) => i.customer_number === number);
        issues.forEach((i) => { if (!flags.includes(i.code)) flags.push(i.code); });

        if (!cust && list.length === 0) return;
        if (proposed === 0 && flags.length === 0 && profileDue === 0) {
            customerRows.push({ number, name: cust ? cust.name : null, profile_due: 0, open_balance: 0, proposed_opening: 0, ui_shown: 0, history_profile: 0, open_orders: [], flags, zero: true });
            return;
        }
        customerRows.push({
            number,
            name: cust ? cust.name : null,
            profile_due: profileDue,
            open_balance: openBalance,
            proposed_opening: proposed,
            ui_shown: uiShown,
            history_profile: historyProfile,
            open_orders: openOwn.map((o) => ({ id: o.id, status: o.status, total: r2(num(o.total_amount)), paid: r2(num(o.amount_paid)), due_added: r2(num(o.due_added)) })),
            flags,
            zero: false,
        });
    });

    customerRows.sort((a, b) => Math.abs(b.proposed_opening) - Math.abs(a.proposed_opening) || String(a.number).localeCompare(String(b.number)));

    // ── Stock ────────────────────────────────────────────────────────────────────────────
    const stockRows = (snap.products || []).map((p) => {
        const stock = r3(num(p.stock_quantity));
        let variants = p.variants;
        if (typeof variants === 'string') { try { variants = JSON.parse(variants); } catch { variants = []; } }
        const items = Array.isArray(variants) ? variants : (variants && Array.isArray(variants.items) ? variants.items : []);
        const variantRows = items
            .map((v, i) => ({ v, i }))
            .filter(({ v }) => v && typeof v === 'object' && v.stock !== undefined && v.stock !== null && v.stock !== '')
            .map(({ v, i }) => ({
                name: String((v.name && String(v.name).trim()) || (v.type && v.value ? `${v.type}: ${v.value}` : (v.value || v.type || v.sku || `Variant ${i + 1}`))).trim(),
                stock: r3(num(v.stock)),
            }));
        const variantSum = r3(variantRows.reduce((s, v) => s + v.stock, 0));
        const flags = [];
        if (stock < 0 || variantRows.some((v) => v.stock < 0)) flags.push('NEGATIVE_STOCK');
        if (variantRows.length > 0 && Math.abs(variantSum - stock) > 0.0005) flags.push('VARIANT_SUM_MISMATCH');
        // Opening movements: per variant when variants carry stock, otherwise one product-level row
        const opening = variantRows.length > 0
            ? variantRows.map((v) => ({ variant_name: v.name, quantity: v.stock }))
            : [{ variant_name: null, quantity: stock }];
        return { product_id: Number(p.id), name: p.name, stock_quantity: stock, variant_sum: variantRows.length ? variantSum : null, variants: variantRows, opening, flags };
    });

    // ── Totals ───────────────────────────────────────────────────────────────────────────
    const flagCounts = {};
    customerRows.forEach((c) => c.flags.forEach((f) => { flagCounts[f] = (flagCounts[f] || 0) + 1; }));
    const stockFlagCounts = {};
    stockRows.forEach((s) => s.flags.forEach((f) => { stockFlagCounts[f] = (stockFlagCounts[f] || 0) + 1; }));

    const nonZero = customerRows.filter((c) => !c.zero);
    return {
        generated_at: new Date().toISOString(),
        excluded_order_ids: [...excludeOrderIds].sort((a, b) => a - b),
        totals: {
            customers: snap.customers.length,
            orders: orders.length,
            customers_with_balance: nonZero.filter((c) => Math.abs(c.proposed_opening) > EPS).length,
            sum_profile_due: r2(nonZero.reduce((s, c) => s + c.profile_due, 0)),
            sum_open_balance: r2(nonZero.reduce((s, c) => s + c.open_balance, 0)),
            sum_proposed_opening: r2(nonZero.reduce((s, c) => s + c.proposed_opening, 0)),
            sum_ui_shown: r2(nonZero.reduce((s, c) => s + c.ui_shown, 0)),
            products: stockRows.length,
            sum_stock: r3(stockRows.reduce((s, p) => s + p.stock_quantity, 0)),
        },
        flag_counts: flagCounts,
        stock_flag_counts: stockFlagCounts,
        customers: nonZero,
        order_issues: orderIssues,
        stock: stockRows,
    };
};

/**
 * Loads everything needed, inside a READ ONLY transaction that is always rolled back.
 * @param {import('pg').Pool|import('pg').Client} pool
 */
/** Reads the snapshot with the caller's client and transaction (used by the cutover). */
const readSnapshot = async (client) => {
        const [customers, orders, payments, products, db] = await Promise.all([
            client.query('SELECT id, number, name, previous_due FROM customers ORDER BY id'),
            client.query(`SELECT id, customer_number, status, total_amount, amount_paid, payment_status, due_added,
                                 is_debt_transferred, debt_source_order_id, created_at FROM orders ORDER BY id`),
            client.query('SELECT order_id, SUM(amount) AS total FROM order_payments GROUP BY order_id'),
            client.query('SELECT id, name, stock_quantity, variants FROM intelligent_product_catalog ORDER BY id'),
            client.query("SELECT current_database() AS name, current_setting('transaction_read_only') AS ro"),
        ]);
        return {
            database: db.rows[0].name,
            readOnly: db.rows[0].ro === 'on',
            customers: customers.rows,
            orders: orders.rows,
            paymentSums: new Map(payments.rows.map((r) => [Number(r.order_id), num(r.total)])),
            paymentsLoaded: true,
            products: products.rows,
        };
};

const loadSnapshot = async (pool) => {
    const isPool = pool && pool.idleCount !== undefined; // pg.Pool vs an already-connected pg.Client
    const client = isPool ? await pool.connect() : pool;
    try {
        await client.query('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
        await client.query("SET LOCAL statement_timeout = '60s'");
        return await readSnapshot(client);
    } finally {
        await client.query('ROLLBACK').catch(() => {});
        if (isPool) client.release();
    }
};

const mask = (number) => {
    const s = String(number || '');
    return s.length <= 5 ? '***' : `${s.slice(0, 5)}…${s.slice(-3)}`;
};
const money = (n) => `৳${Number(n).toLocaleString('en-US', { minimumFractionDigits: 0, maximumFractionDigits: 2 })}`;

/** Markdown for sign-off. Phone numbers are masked unless maskNumbers === false. */
const renderMarkdown = (report, { database = '?', maskNumbers = true, limit = 200 } = {}) => {
    const id = (n) => (maskNumbers ? mask(n) : n);
    const t = report.totals;
    const L = [];
    L.push(`# Opening-balance reconcile — ${database}`);
    L.push('');
    L.push(`Generated ${report.generated_at} in a READ ONLY transaction (nothing was written).`);
    if (report.excluded_order_ids.length) L.push(`Excluded orders (test data to clean before cutover): ${report.excluded_order_ids.length} ids (${report.excluded_order_ids[0]}…${report.excluded_order_ids[report.excluded_order_ids.length - 1]}).`);
    L.push('');
    L.push('## Rule used');
    L.push('');
    L.push('`opening balance = customers.previous_due + Σ (total_amount − amount_paid) of open orders that were not debt-transferred`');
    L.push('(open = not delivered / cancelled / returned / merged). Opening stock = current `stock_quantity`, per variant where variants carry stock.');
    L.push('');
    L.push('## Totals');
    L.push('');
    L.push('| | |');
    L.push('|---|---|');
    L.push(`| Customers / orders | ${t.customers} / ${t.orders} |`);
    L.push(`| Customers with a non-zero opening balance | ${t.customers_with_balance} |`);
    L.push(`| Σ previous_due (delivered debt) | ${money(t.sum_profile_due)} |`);
    L.push(`| Σ open-order balances | ${money(t.sum_open_balance)} |`);
    L.push(`| **Σ proposed opening balances** | **${money(t.sum_proposed_opening)}** |`);
    L.push(`| Σ what the UI shows today | ${money(t.sum_ui_shown)} |`);
    L.push(`| Products / Σ stock | ${t.products} / ${t.sum_stock} |`);
    L.push('');
    L.push('## Flags (customers)');
    L.push('');
    const fc = Object.entries(report.flag_counts);
    if (!fc.length) L.push('None.');
    else {
        L.push('| Flag | Customers | Meaning |');
        L.push('|---|---|---|');
        fc.sort((a, b) => b[1] - a[1]).forEach(([f, c]) => L.push(`| ${f} | ${c} | ${FLAG_INFO[f] || ''} |`));
    }
    L.push('');
    L.push('## Customers (largest balances first)');
    L.push('');
    L.push('| Customer | previous_due | open orders | proposed opening | UI today | delivered-history | flags |');
    L.push('|---|---:|---|---:|---:|---:|---|');
    report.customers.slice(0, limit).forEach((c) => {
        const open = c.open_orders.map((o) => `#${o.id} ${o.status} ${money(o.total - o.paid)}${o.due_added ? ` (carried ${money(o.due_added)})` : ''}`).join('<br>') || '—';
        L.push(`| ${id(c.number)} | ${money(c.profile_due)} | ${open} | **${money(c.proposed_opening)}** | ${money(c.ui_shown)} | ${money(c.history_profile)} | ${c.flags.join(', ') || '—'} |`);
    });
    if (report.customers.length > limit) L.push(`\n…${report.customers.length - limit} more in the CSV.`);
    L.push('');
    L.push('## Order-level issues');
    L.push('');
    if (!report.order_issues.length) L.push('None.');
    else {
        L.push('| Order | Customer | Status | Issue | Detail |');
        L.push('|---|---|---|---|---|');
        report.order_issues.slice(0, limit).forEach((i) => L.push(`| #${i.order_id} | ${id(i.customer_number)} | ${i.status} | ${i.code} | ${i.detail} |`));
    }
    L.push('');
    L.push('## Stock');
    L.push('');
    const sf = Object.entries(report.stock_flag_counts);
    if (sf.length) sf.forEach(([f, c]) => L.push(`- **${f}**: ${c} product(s) — ${STOCK_FLAG_INFO[f]}`));
    else L.push('No stock flags.');
    const flaggedStock = report.stock.filter((s) => s.flags.length);
    if (flaggedStock.length) {
        L.push('');
        L.push('| Product | stock_quantity | Σ variants | flags |');
        L.push('|---|---:|---:|---|');
        flaggedStock.slice(0, limit).forEach((s) => L.push(`| #${s.product_id} ${String(s.name || '').replace(/\|/g, '/')} | ${s.stock_quantity} | ${s.variant_sum ?? '—'} | ${s.flags.join(', ')} |`));
    }
    L.push('');
    return L.join('\n');
};

const csvCell = (v) => {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
/** Full per-customer CSV (unmasked; contains phone numbers — never commit it). */
const renderCustomersCsv = (report) => {
    const head = ['customer_number', 'name', 'previous_due', 'open_balance', 'proposed_opening', 'ui_shown', 'delivered_history', 'open_order_ids', 'flags'];
    const rows = report.customers.map((c) => [c.number, c.name, c.profile_due, c.open_balance, c.proposed_opening, c.ui_shown, c.history_profile, c.open_orders.map((o) => o.id).join(' '), c.flags.join(' ')]);
    return [head, ...rows].map((r) => r.map(csvCell).join(',')).join('\n') + '\n';
};

module.exports = {
    computeReconcile, loadSnapshot, readSnapshot, renderMarkdown, renderCustomersCsv, parseIdList, FLAG_INFO, STOCK_FLAG_INFO, CLOSED,
};
