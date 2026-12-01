/**
 * cutover.js — one-time switch to the append-only ledger (Phase B-1b).
 *
 * Runs inside the CALLER's transaction (the CLI rolls back unless --apply; the test seed commits):
 *   1. optional data cleanup signed off in B-1: delete test orders, zero leftover previous_due
 *   2. product stock_quantity := Σ variant stock where variants carry stock (signed off)
 *   3. opening_balance per customer, computed by the SAME code as the reconcile report
 *   4. opening stock per product / variant (same mapping as the catalog trigger)
 *   5. orders.ledger_baseline := the order's own charge already inside the opening balance
 *   6. ledger_state row -> triggers start posting from here on
 * and verifies that ledger and stock sums match before returning.
 */
'use strict';

const { readSnapshot, computeReconcile } = require('./opening-balance');

class CutoverError extends Error {}

const r2 = (n) => Math.round(n * 100) / 100;

/**
 * @param {import('pg').ClientBase} client  inside an open transaction
 * @param {{deleteOrderIds?:number[], zeroDueFor?:string[], log?:(msg:string)=>void}} [opts]
 */
const performCutover = async (client, { deleteOrderIds = [], zeroDueFor = [], log = () => {} } = {}) => {
    const live = await client.query('SELECT ledger_is_live() AS live');
    if (live.rows[0].live) throw new CutoverError('Ledger is already live (ledger_state exists); cutover runs once.');

    // Nobody else may change money or stock while we snapshot and post
    await client.query(`LOCK TABLE customers, orders, order_payments, intelligent_product_catalog,
                        customer_ledger_entries, stock_movements, ledger_state IN EXCLUSIVE MODE`);

    // 1. Signed-off cleanup
    if (deleteOrderIds.length) {
        const del = await client.query('DELETE FROM orders WHERE id = ANY($1::int[]) RETURNING id', [deleteOrderIds]);
        log(`deleted ${del.rowCount} order(s) (payments and logs cascade)`);
    }
    if (zeroDueFor.length) {
        const z = await client.query(
            'UPDATE customers SET previous_due = 0 WHERE number = ANY($1::text[]) AND previous_due <> 0 RETURNING number',
            [zeroDueFor]
        );
        log(`zeroed previous_due for ${z.rowCount} customer(s)`);
        if (z.rowCount !== zeroDueFor.length) log(`note: ${zeroDueFor.length - z.rowCount} number(s) had no non-zero previous_due`);
    }

    // 2. Product stock = Σ variants where variants carry stock
    const st = await client.query(`
        UPDATE intelligent_product_catalog p
           SET stock_quantity = s.total
          FROM (SELECT c.id, sum(m.quantity) AS total
                  FROM intelligent_product_catalog c, product_stock_map(c.stock_quantity, c.variants) m
                 WHERE m.variant_name IS NOT NULL
                 GROUP BY c.id) s
         WHERE p.id = s.id AND p.stock_quantity IS DISTINCT FROM s.total
     RETURNING p.id`);
    log(`aligned stock_quantity with variant stock for ${st.rowCount} product(s)`);

    // 3. Opening balances (same rule and code as the signed-off report)
    const report = computeReconcile(await readSnapshot(client));
    let customers = 0;
    for (const c of report.customers) {
        if (Math.abs(c.proposed_opening) < 0.005) continue;
        await client.query(
            `INSERT INTO customer_ledger_entries (customer_number, entry_type, amount, source_key, reason)
             VALUES ($1, 'opening_balance', $2, $3, 'opening balance at ledger cutover')`,
            [c.number, c.proposed_opening, `opening:${c.number}`]
        );
        customers += 1;
    }

    // 4. Opening stock
    const so = await client.query(`
        INSERT INTO stock_movements (tenant_id, product_id, product_name, variant_name, movement_type, quantity, source_key, reason)
        SELECT c.tenant_id, c.id, c.name, m.variant_name, 'opening', m.quantity,
               'opening:' || c.id || ':' || coalesce(m.variant_name, ''), 'opening stock at ledger cutover'
          FROM intelligent_product_catalog c, product_stock_map(c.stock_quantity, c.variants) m
         WHERE m.quantity <> 0`);

    // 5. Baselines: what each order's own charge already contributed to the opening balance
    await client.query('UPDATE orders SET ledger_baseline = order_ledger_target(status, total_amount, due_added)');

    // Verify before switching on
    const sums = await client.query(`
        SELECT (SELECT coalesce(sum(amount), 0) FROM customer_ledger_entries) AS ledger,
               (SELECT count(*) FROM (
                    SELECT c.id, m.variant_name, m.quantity
                      FROM intelligent_product_catalog c, product_stock_map(c.stock_quantity, c.variants) m
                     WHERE m.quantity <> 0
                    EXCEPT
                    SELECT product_id, variant_name, quantity FROM stock_levels) d) AS stock_mismatches`);
    const ledgerTotal = r2(Number(sums.rows[0].ledger));
    if (Math.abs(ledgerTotal - report.totals.sum_proposed_opening) > 0.005) {
        throw new CutoverError(`ledger total ${ledgerTotal} != report total ${report.totals.sum_proposed_opening}`);
    }
    if (Number(sums.rows[0].stock_mismatches) !== 0) throw new CutoverError('opening stock does not match the catalog');

    // 6. Switch on
    const summary = {
        customers_with_opening: customers,
        opening_total: ledgerTotal,
        stock_rows: so.rowCount,
        deleted_orders: deleteOrderIds.length,
        zeroed_due: zeroDueFor.length,
        flag_counts: report.flag_counts,
    };
    await client.query('INSERT INTO ledger_state (summary) VALUES ($1)', [JSON.stringify(summary)]);
    log(`opening balances: ${customers} customer(s), total ${ledgerTotal}; opening stock rows: ${so.rowCount}`);
    return { summary, report };
};

module.exports = { performCutover, CutoverError };
