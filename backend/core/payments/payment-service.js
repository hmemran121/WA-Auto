/**
 * payment-service.js — recording customer payments on orders (Phase A-8).
 *
 * One PostgreSQL transaction per request, with the order row (and its debt-chain head) locked
 * `FOR UPDATE`, so concurrent requests on the same order are applied one after another against
 * the real current balance instead of a stale read.
 *
 * Idempotency: the client sends an `idempotency_key` per submit. The key is stored on the payment
 * row (UNIQUE). A repeated request with the same key returns the original result and records
 * nothing; the same key on a different order or amount is a 409.
 *
 * Request shapes:
 *   { amount, method, notes, idempotency_key }      amount = money to ADD (preferred)
 *   { amount_paid, ... }                             legacy: new absolute total; the difference
 *                                                    is computed under the lock
 * A negative difference is a correction: it needs `ledger.adjust` and a `reason`, and is recorded
 * as an `adjustment` row (never a silent overwrite of amount_paid).
 */
'use strict';

const { withTransaction } = require('../database/db-pg');
const { hasPermission } = require('../auth/permissions');

const MAX_AMOUNT = 10_000_000;
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,100}$/;
const METHODS = new Set(['cash', 'bkash', 'nagad', 'rocket', 'bank', 'card', 'transfer', 'other']);
const MAX_CHAIN_HOPS = 50;

class PaymentError extends Error {
    constructor(status, message, code) {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const round2 = (n) => Math.round(n * 100) / 100;
const toNumber = (v) => {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number') return v;
    const s = String(v).replace(/[৳,\s]/g, '').replace(/^tk/i, '');
    return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
};
const statusFor = (paid, total) => (paid >= total && total > 0 ? 'paid' : (paid > 0 ? 'partial' : 'pending'));
const taka = (n) => `৳${Number(n).toLocaleString('en-US')}`;

/** Validates and normalises the request body. Throws PaymentError(400). */
const parseRequest = (body = {}) => {
    const hasDelta = body.amount !== undefined && body.amount !== null && body.amount !== '';
    const hasAbsolute = body.amount_paid !== undefined && body.amount_paid !== null && body.amount_paid !== '';
    if (!hasDelta && !hasAbsolute) throw new PaymentError(400, 'Send `amount` (money received).', 'amount_required');

    const raw = toNumber(hasDelta ? body.amount : body.amount_paid);
    if (!Number.isFinite(raw) || Math.abs(raw) > MAX_AMOUNT) throw new PaymentError(400, 'Invalid amount.', 'invalid_amount');
    if (!hasDelta && raw < 0) throw new PaymentError(400, 'amount_paid cannot be negative.', 'invalid_amount');

    const key = body.idempotency_key == null || body.idempotency_key === '' ? null : String(body.idempotency_key);
    if (key !== null && !KEY_PATTERN.test(key)) throw new PaymentError(400, 'Invalid idempotency_key.', 'invalid_key');

    const method = String(body.method || 'cash').toLowerCase().slice(0, 50);
    if (!METHODS.has(method)) throw new PaymentError(400, `Unknown payment method "${method}".`, 'invalid_method');

    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    const notes = typeof body.notes === 'string' ? body.notes.trim().slice(0, 1000) : '';

    return { mode: hasDelta ? 'delta' : 'absolute', value: round2(raw), key, method, reason, notes };
};

/** Follows the debt-transfer chain to the active head (same rules as db.findActiveSuccessiveMaster). */
const findChainHead = async (client, order) => {
    if (Number(order.is_debt_transferred) !== 1 || !order.debt_source_order_id) return null;
    const seen = new Set([order.id]);
    let id = order.debt_source_order_id;
    for (let hop = 0; hop < MAX_CHAIN_HOPS && id && !seen.has(id); hop++) {
        seen.add(id);
        const { rows } = await client.query(
            'SELECT id, status, is_debt_transferred, debt_source_order_id FROM orders WHERE id = $1', [id]
        );
        const row = rows[0];
        if (!row) return null;
        if (Number(row.is_debt_transferred) === 1 && row.debt_source_order_id && row.status !== 'cancelled') {
            id = row.debt_source_order_id;
            continue;
        }
        return row.id === order.id ? null : row.id;
    }
    return null;
};

const orderSummary = (o) => ({ id: o.id, amount_paid: Number(o.amount_paid) || 0, payment_status: o.payment_status, status: o.status });

/**
 * Records a payment (or correction) on an order.
 * @param {object} args
 * @param {number|string} args.orderId
 * @param {object} args.body   request body (see file header)
 * @param {{userId?:string, role:string}} args.user
 * @returns {Promise<{result:'recorded'|'replayed'|'noop', payment?:object, order:object, headId:number|null, customerNumber?:string, delivered?:boolean}>}
 */
const recordOrderPayment = async ({ orderId, body, user }) => {
    const id = Number.parseInt(orderId, 10);
    if (!Number.isInteger(id) || id <= 0) throw new PaymentError(400, 'Invalid order id.', 'invalid_order');
    const req = parseRequest(body);

    try {
        return await withTransaction(async (client) => {
            const { rows: orderRows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
            const order = orderRows[0];
            if (!order) throw new PaymentError(404, 'Order not found', 'not_found');

            // Replay? (checked after the lock, so a concurrent duplicate sees the first one's row)
            if (req.key) {
                const { rows } = await client.query('SELECT * FROM order_payments WHERE idempotency_key = $1', [req.key]);
                const prior = rows[0];
                if (prior) {
                    const sameOrder = Number(prior.order_id) === id;
                    const sameAmount = req.mode === 'absolute' || round2(Number(prior.amount)) === req.value;
                    if (!sameOrder || !sameAmount) {
                        throw new PaymentError(409, 'This idempotency_key was already used for a different payment.', 'key_reused');
                    }
                    return { result: 'replayed', payment: prior, order: orderSummary(order), headId: null };
                }
            }

            const oldPaid = round2(Number(order.amount_paid) || 0);
            const delta = req.mode === 'delta' ? req.value : round2(req.value - oldPaid);
            if (delta === 0) return { result: 'noop', order: orderSummary(order), headId: null };

            const isAdjustment = delta < 0;
            if (isAdjustment) {
                if (!user || !hasPermission(user.role, 'ledger.adjust')) {
                    throw new PaymentError(403, 'Lowering a recorded payment needs the ledger.adjust permission (manager).', 'forbidden_adjustment');
                }
                if (!req.reason) throw new PaymentError(400, 'A reason is required to lower a recorded payment.', 'reason_required');
            }
            const newPaid = round2(oldPaid + delta);
            if (newPaid < 0) throw new PaymentError(400, `Cannot lower the paid amount below zero (currently ${taka(oldPaid)}).`, 'below_zero');

            const total = Number(order.total_amount) || 0;
            const newStatus = statusFor(newPaid, total);
            const kind = isAdjustment ? 'adjustment' : 'payment';
            const createdBy = user && user.userId ? user.userId : null;
            const notes = req.notes || (isAdjustment ? 'Payment correction' : 'Manual Payment Entry');

            const { rows: payRows } = await client.query(
                `INSERT INTO order_payments (order_id, amount, method, notes, idempotency_key, created_by, kind, reason)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
                [id, delta, isAdjustment ? 'adjustment' : req.method, notes, req.key, createdBy, kind, req.reason || null]
            );
            const { rows: updRows } = await client.query(
                'UPDATE orders SET amount_paid = $1, payment_status = $2 WHERE id = $3 RETURNING *',
                [newPaid, newStatus, id]
            );
            await client.query(
                `INSERT INTO order_logs (order_id, action, from_status, to_status, note) VALUES ($1, $2, $3, $4, $5)`,
                [id, isAdjustment ? 'payment_adjustment' : 'payment', order.payment_status, newStatus,
                    isAdjustment
                        ? `✏️ Payment corrected by ${taka(delta)} (${taka(oldPaid)} → ${taka(newPaid)}). Reason: ${req.reason}`
                        : `💰 Payment of ${taka(delta)} received via ${req.method}.`]
            );

            // Linked payment on the debt-chain head (same behaviour as the old smart payment engine)
            let headId = await findChainHead(client, order);
            if (headId) {
                const { rows: headRows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [headId]);
                const head = headRows[0];
                if (head) {
                    const headPaid = round2((Number(head.amount_paid) || 0) + delta);
                    const headStatus = statusFor(headPaid, Number(head.total_amount) || 0);
                    await client.query(
                        `INSERT INTO order_payments (order_id, amount, method, notes, created_by, kind, reason)
                         VALUES ($1, $2, $3, $4, $5, 'linked', $6)`,
                        [head.id, delta, isAdjustment ? 'adjustment' : req.method,
                            `[LINKED] Payment from Predecessor Order #${id}. ${notes}`.trim(), createdBy, req.reason || null]
                    );
                    await client.query('UPDATE orders SET amount_paid = $1, payment_status = $2 WHERE id = $3', [headPaid, headStatus, head.id]);
                    await client.query(
                        `INSERT INTO order_logs (order_id, action, from_status, to_status, note) VALUES ($1, 'linked_payment', $2, $3, $4)`,
                        [head.id, head.payment_status, headStatus, `🔗 Linked payment of ${taka(delta)} from Order #${id}.`]
                    );
                } else {
                    headId = null;
                }
            }

            // Delivered orders already moved their balance into the customer's previous_due
            const delivered = order.status === 'delivered';
            if (delivered) {
                await client.query(
                    'UPDATE customers SET previous_due = GREATEST(0, COALESCE(previous_due, 0) - $1) WHERE number = $2',
                    [delta, order.customer_number]
                );
            }

            return {
                result: 'recorded',
                payment: payRows[0],
                order: orderSummary(updRows[0]),
                headId,
                customerNumber: order.customer_number,
                delivered,
            };
        });
    } catch (err) {
        // Two concurrent requests with one key on different orders: the UNIQUE index stops the second
        if (err && err.code === '23505' && /idempotency/.test(err.constraint || err.message || '')) {
            throw new PaymentError(409, 'This idempotency_key was already used for a different payment.', 'key_reused');
        }
        throw err;
    }
};

module.exports = { recordOrderPayment, parseRequest, PaymentError, METHODS };
