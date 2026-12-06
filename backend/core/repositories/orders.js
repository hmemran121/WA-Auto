'use strict';
/**
 * Orders (B-4.3): order reads, the customer's financial snapshot and ledger view, the debt chain of merged
 * orders, AI personalisation data and the customer LTV recalculation. Ported 1:1 from db.js (same names,
 * same result shapes and sums; db.js re-exports). Writes that move money (payments, merges, procurement)
 * live in their services and in the finance step.
 */
const { one, many, changes } = require('./base');
const { parseJson } = require('../../utils/json');
const { formatNumber } = require('../../utils/phoneFormatter');

const ORDER_WITH_CUSTOMER = `SELECT o.*, c.name AS customer_name, COALESCE(o.shipping_address, c.address) AS customer_address
                               FROM orders o
                               LEFT JOIN customers c ON o.customer_number = c.number`;

/** For AI replies: the customer's name, engagement level, tags and latest order. Unknown number → Guest. */
const getPersonalizationData = async (number) => {
    const row = await one(
        `SELECT c.name, c.last_purchase, c.engagement_score, c.tags,
                o.status AS order_status, o.tracking_id, o.scheduled_delivery, o.total_amount
           FROM customers c
           LEFT JOIN orders o ON c.number = o.customer_number
          WHERE c.number = $1
          ORDER BY o.created_at DESC LIMIT 1`,
        [number],
    );
    if (!row) return { name: 'Guest', engagement: 'new', history: null, last_order: null };
    const engagement = row.engagement_score > 50 ? 'VIP' : (row.engagement_score > 10 ? 'Regular' : 'New');
    return {
        name: row.name || 'Friend',
        engagement,
        history: row.last_purchase,
        tags: parseJson(row.tags, []),
        last_order: row.order_status ? {
            status: row.order_status,
            tracking: row.tracking_id,
            delivery: row.scheduled_delivery,
            amount: row.total_amount,
        } : null,
    };
};

const verifyOrder = async (id, status) => ({
    success: true,
    changes: await changes('UPDATE orders SET human_verified = $1 WHERE id = $2', [status ? 1 : 0, id]),
});

/** All orders (or one customer's), newest first, with the customer's name and the delivery address. */
const getOrders = (customer_number = null) => (customer_number
    ? many(`${ORDER_WITH_CUSTOMER} WHERE o.customer_number = $1 ORDER BY o.created_at DESC`, [customer_number])
    : many(`${ORDER_WITH_CUSTOMER} ORDER BY o.created_at DESC`));

/** One order; `undefined` (not null) when there is none, as before. */
const getOrderById = async (id) => (await many(`${ORDER_WITH_CUSTOMER} WHERE o.id = $1`, [id]))[0];

/**
 * The customer's financial snapshot (orders not moved to another order): order count, lifetime value
 * (delivered), amount due, return rate and a trust score (100, −20 per return, +5 per other order, 0–100).
 */
const getCustomerFinancialDNA = async (number) => {
    const row = await one(
        `SELECT COUNT(id) AS total_orders,
                SUM(CASE WHEN status = 'delivered' THEN COALESCE(total_amount, 0) ELSE 0 END) AS ltv,
                SUM(CASE WHEN status IN ('pending', 'processed', 'shipped', 'delivered') THEN (COALESCE(total_amount, 0) - COALESCE(amount_paid, 0)) ELSE 0 END) AS total_due,
                SUM(CASE WHEN status = 'cancelled' OR status = 'returned' THEN 1 ELSE 0 END) AS total_returns
           FROM orders
          WHERE customer_number = $1 AND is_debt_transferred = 0`,
        [formatNumber(number)],
    );
    const returnRate = row.total_orders > 0 ? (row.total_returns / row.total_orders) * 100 : 0;
    let trustScore = 100 - (row.total_returns * 20) + ((row.total_orders - row.total_returns) * 5);
    trustScore = Math.max(0, Math.min(100, trustScore));
    return {
        totalOrders: row.total_orders || 0,
        ltv: row.ltv || 0,
        totalDue: Math.max(0, row.total_due || 0),
        returnRate: parseFloat(returnRate.toFixed(2)),
        trustScore: Math.round(trustScore),
    };
};

const amountOf = (value) => parseFloat(value.toString().replace(/[^0-9.]/g, '')) || 0;

/**
 * Every money event of a customer, newest first: BILLING per order (plus RETURN for cancelled / returned
 * ones), PAYMENT per payment (a transfer's note "Merged Order #N" gives source_order_id) and TRANSFER per
 * merge log (amount from "…: 560" in the note).
 */
const getCustomerFinancialLedger = async (number) => {
    const cleanNumber = formatNumber(number);
    const orders = await many('SELECT id, total_amount, created_at, status, shipping_address FROM orders WHERE customer_number = $1', [cleanNumber]);
    const payments = await many(
        `SELECT p.id, p.amount, p.payment_date AS timestamp, p.method, p.notes, p.order_id
           FROM order_payments p
           JOIN orders o ON p.order_id = o.id
          WHERE o.customer_number = $1`,
        [cleanNumber],
    );
    const logs = await many(
        `SELECT l.id, l.order_id, l.action, l.note, l.timestamp
           FROM order_logs l
           JOIN orders o ON l.order_id = o.id
          WHERE o.customer_number = $1 AND l.action IN ('merge', 'restoration')`,
        [cleanNumber],
    );
    console.log(`[DB] Ledger Fetch for ${cleanNumber}: Orders=${orders.length}, Payments=${payments.length}, Logs=${logs.length}`);

    const events = [];
    orders.forEach((o) => {
        events.push({
            type: 'BILLING',
            timestamp: o.created_at,
            amount: amountOf(o.total_amount),
            order_id: o.id,
            status: o.status,
            address: o.shipping_address,
            note: `Order #${o.id} placed`,
        });
        if (o.status === 'cancelled' || o.status === 'returned') {
            events.push({
                type: 'RETURN',
                timestamp: o.created_at,
                amount: -amountOf(o.total_amount),
                order_id: o.id,
                address: o.shipping_address,
                note: `Order #${o.id} ${o.status}`,
            });
        }
    });
    payments.forEach((p) => {
        let sourceOrderId = null;
        if (p.method === 'transfer' && p.notes) {
            const match = p.notes.match(/Merged Order #(\d+)/);
            if (match) sourceOrderId = parseInt(match[1], 10);
        }
        events.push({
            type: 'PAYMENT',
            timestamp: p.timestamp,
            amount: p.amount,
            order_id: p.order_id,
            source_order_id: sourceOrderId,
            method: p.method,
            note: p.notes || `Payment for Order #${p.order_id}`,
        });
    });
    logs.forEach((l) => {
        if (l.action !== 'merge') return;
        const amountMatch = (l.note || '').match(/:\s*(\d+)/);
        events.push({
            type: 'TRANSFER',
            timestamp: l.timestamp,
            order_id: l.order_id,
            amount: amountMatch ? parseFloat(amountMatch[1]) : 0,
            note: l.note || `Debt transferred from Order #${l.order_id}`,
        });
    });

    events.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    console.log(`[DB] Final Ledger Events for ${cleanNumber}: ${events.length}`);
    return events;
};

const appendOrderNote = async (id, note) => ({
    success: true,
    changes: await changes(`UPDATE orders SET order_notes = COALESCE(order_notes, '') || $1 WHERE id = $2`, [`\n${note}`, id]),
});

/**
 * The customer's open orders with money due and a lower id than the current one, oldest first. An order
 * whose debt was moved counts only when it was moved to the current order.
 */
const getPreviousUnpaidOrders = (customerNumber, currentOrderId = 9999999) => many(
    `SELECT * FROM orders
      WHERE customer_number = $1
        AND id < $2
        AND (is_debt_transferred = 0 OR debt_source_order_id = $2)
        AND status IN ('delivered', 'shipped', 'processing', 'pending')
        AND (COALESCE(total_amount, 0) - COALESCE(amount_paid, 0)) > 0.01
      ORDER BY created_at ASC`,
    [customerNumber, currentOrderId],
);

const getOrderLogs = (orderId) => many('SELECT * FROM order_logs WHERE order_id = $1 ORDER BY timestamp DESC', [orderId]);

/** Every 'merged' order whose debt ended up in this master order (follows the chain backwards, any depth). */
const getMergedPredecessorsRecursive = async (masterOrderId) => (await many(
    `WITH RECURSIVE ancestors(id, status, items, total_amount, created_at, debt_source_order_id) AS (
         SELECT id, status, items, total_amount, created_at, debt_source_order_id
           FROM orders WHERE debt_source_order_id = $1
         UNION ALL
         SELECT o.id, o.status, o.items, o.total_amount, o.created_at, o.debt_source_order_id
           FROM orders o
           JOIN ancestors a ON o.debt_source_order_id = a.id
     )
     SELECT * FROM ancestors WHERE status = 'merged'`,
    [masterOrderId],
)) || [];

/**
 * Follows the debt chain forward from this order to the order that holds its debt now (the first one that
 * has not moved its debt on, or is cancelled). null when the order moved no debt or does not exist.
 */
const findActiveSuccessiveMaster = async (orderId) => {
    const start = await one('SELECT debt_source_order_id FROM orders WHERE id = $1', [orderId]);
    if (!(start && start.debt_source_order_id)) return null;
    let id = start.debt_source_order_id;
    for (;;) {
        const row = await one(
            'SELECT id, status, is_debt_transferred, debt_source_order_id, total_amount, amount_paid FROM orders WHERE id = $1',
            [id],
        );
        if (!row) return null;
        if (row.is_debt_transferred === 1 && row.debt_source_order_id && row.status !== 'cancelled') {
            id = row.debt_source_order_id;
        } else {
            return row;
        }
    }
};

/**
 * The orders that moved their debt into this one (any depth), farthest first, each with `depth` and its
 * payments (a payment read that fails gives []).
 */
const getDetailedDebtChain = async (orderId) => {
    let orders;
    try {
        orders = await many(
            `WITH RECURSIVE ancestors(id, depth) AS (
                 SELECT id, 0 FROM orders WHERE id = $1
                 UNION ALL
                 SELECT o.id, a.depth + 1
                   FROM orders o
                   JOIN ancestors a ON o.debt_source_order_id = a.id
             )
             SELECT o.*, a.depth
               FROM orders o
               JOIN ancestors a ON o.id = a.id
              WHERE o.id != $1
              ORDER BY a.depth DESC`,
            [orderId],
        );
    } catch (err) {
        console.error('[DB] Debt Chain SQL Error:', err);
        throw err;
    }
    if (!orders || orders.length === 0) return [];
    return Promise.all(orders.map(async (order) => {
        let payments;
        try {
            payments = (await many('SELECT * FROM order_payments WHERE order_id = $1', [order.id])) || [];
        } catch {
            payments = [];
        }
        return { ...order, payments };
    }));
};

/** The customer's open orders (pending, processing, shipped), newest first, for the order picker. */
const getActiveOrdersByCustomer = (number) => many(
    `SELECT id, status, total_amount, shipping_address, created_at
       FROM orders
      WHERE customer_number = $1 AND status IN ('pending', 'processing', 'shipped')
      ORDER BY id DESC`,
    [number],
);

const getOrderPayments = (orderId) => many('SELECT * FROM order_payments WHERE order_id = $1 ORDER BY payment_date ASC', [orderId]);

/**
 * Recomputes the customer's lifetime value from orders that are not cancelled, merged or moved, and marks
 * the customer as 'customer' when it is above 0. Resolves { ltv, changes }.
 */
const recalculateCustomerLTV = async (number) => {
    const row = await one(
        `SELECT SUM(COALESCE(total_amount, 0)) AS ltv
           FROM orders
          WHERE customer_number = $1 AND status NOT IN ('cancelled', 'merged') AND is_debt_transferred = 0`,
        [number],
    );
    const ltv = row?.ltv || 0;
    const n = await changes(
        `UPDATE customers
            SET lifetime_value = $1,
                lifecycle_stage = CASE WHEN $2 > 0 THEN 'customer' ELSE lifecycle_stage END
          WHERE number = $3`,
        [ltv, ltv, number],
    );
    return { ltv, changes: n };
};

module.exports = {
    getPersonalizationData,
    verifyOrder,
    getOrders,
    getOrderById,
    getCustomerFinancialDNA,
    getCustomerFinancialLedger,
    appendOrderNote,
    getPreviousUnpaidOrders,
    getOrderLogs,
    getMergedPredecessorsRecursive,
    findActiveSuccessiveMaster,
    getDetailedDebtChain,
    getOrderPayments,
    getActiveOrdersByCustomer,
    recalculateCustomerLTV,
};
