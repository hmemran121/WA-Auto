/**
 * balances.js — what a customer owes, read from the ledger once it is live (Phase B-1b).
 *
 * Before the cutover (no ledger_state row) callers keep the legacy calculation; after it the
 * ledger is the only source: SUM(customer_ledger_entries.amount).
 * The API field stays `previous_due` for frontend compatibility.
 */
'use strict';

const { query } = require('../database/db-pg');

/** SQL expression for a customer's due, given the customers-table alias. */
const customerDueSql = (alias = 'customers') => `(CASE WHEN ledger_is_live()
    THEN coalesce((SELECT sum(l.amount) FROM customer_ledger_entries l WHERE l.customer_number = ${alias}.number), 0)
    ELSE coalesce(${alias}.previous_due, 0) END)`;

/**
 * @param {string[]} [numbers] limit to these customers (all when omitted)
 * @returns {Promise<Map<string, number>|null>} null while the ledger is not live
 */
const getLedgerDueMap = async (numbers) => {
    const live = await query('SELECT ledger_is_live() AS live');
    if (!live.rows[0].live) return null;
    const res = numbers
        ? await query('SELECT customer_number, sum(amount) AS balance FROM customer_ledger_entries WHERE customer_number = ANY($1::text[]) GROUP BY customer_number', [numbers])
        : await query('SELECT customer_number, sum(amount) AS balance FROM customer_ledger_entries GROUP BY customer_number');
    return new Map(res.rows.map((r) => [r.customer_number, Math.round(Number(r.balance) * 100) / 100]));
};

module.exports = { customerDueSql, getLedgerDueMap };
