/**
 * timeline.js — a customer's financial timeline and summary from the ledger (Phase B-2).
 * Same event shape the UI already renders (FinancialLedger.tsx), plus the running balance.
 */
'use strict';

const { query } = require('../database/db-pg');

const TYPE = {
    opening_balance: 'OPENING',
    order_charge: 'BILLING',
    order_reversal: 'RETURN',
    weight_adjustment: 'ADJUSTMENT',
    payment: 'PAYMENT',
    payment_adjustment: 'ADJUSTMENT',
    manual_adjustment: 'ADJUSTMENT',
};
const NOTE = {
    opening_balance: 'পূর্বের হিসাব (Opening balance)',
    order_charge: 'Order charged',
    order_reversal: 'Order cancelled / returned',
    weight_adjustment: 'Actual weight adjustment',
    payment: 'Payment received',
    payment_adjustment: 'Payment corrected',
    manual_adjustment: 'Manual adjustment',
};

/** @returns {Promise<object[]|null>} newest first; null while the ledger is not live */
const getCustomerTimeline = async (number) => {
    const live = await query('SELECT ledger_is_live() AS live');
    if (!live.rows[0].live) return null;
    const { rows } = await query(
        `SELECT l.id, l.entry_type, l.amount, l.order_id, l.payment_id, l.reason, l.created_at, p.method,
                sum(l.amount) OVER (ORDER BY l.created_at, l.id) AS balance_after
           FROM customer_ledger_entries l LEFT JOIN order_payments p ON p.id = l.payment_id
          WHERE l.customer_number = $1
          ORDER BY l.created_at DESC, l.id DESC`, [number]
    );
    return rows.map((r) => ({
        id: Number(r.id),
        type: TYPE[r.entry_type] || 'ADJUSTMENT',
        entry_type: r.entry_type,
        timestamp: r.created_at,
        amount: Math.abs(Number(r.amount)),
        signed_amount: Number(r.amount),
        balance_after: Math.round(Number(r.balance_after) * 100) / 100,
        order_id: r.order_id || undefined,
        method: r.method || undefined,
        note: r.reason ? `${NOTE[r.entry_type] || r.entry_type} — ${r.reason}` : (NOTE[r.entry_type] || r.entry_type),
    }));
};

/** totalDue from the ledger; the other figures stay order-based. null while not live. */
const getLedgerDue = async (number) => {
    const { rows } = await query(
        `SELECT ledger_is_live() AS live,
                (SELECT coalesce(sum(amount), 0) FROM customer_ledger_entries WHERE customer_number = $1) AS due`, [number]
    );
    return rows[0].live ? Math.round(Number(rows[0].due) * 100) / 100 : null;
};

module.exports = { getCustomerTimeline, getLedgerDue };
