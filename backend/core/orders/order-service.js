/**
 * order-service.js — the one place orders are created and changed, for OMS and fish (Phase B-2).
 *
 * Every operation is ONE PostgreSQL transaction with the order (and customer) rows locked.
 * Money is never moved by hand: the ledger triggers post the difference of the order's own charge
 * (items + delivery + packaging − discount) and payment rows post credits (B-1b). Stock changes go
 * through stock.js with labelled movements (order_deduct / order_return / weight_adjustment).
 *
 * Rules (signed off 2026-12-01):
 *   - no new order-to-order debt transfer chains: new orders have due_added = 0; what the customer
 *     owes from before lives in the ledger and is shown on the memo;
 *   - customers.previous_due is no longer written (legacy column, read only before cutover);
 *   - a new order for a customer who already has an open (pending/processing) order to the same
 *     address is added INTO that order (one shipment, same order number) instead of creating a
 *     second order and merging/transferring;
 *   - fish stock is taken at confirmation (creation by staff) by GROSS weight; at /manifest the
 *     actual weight replaces it and the difference is a weight_adjustment in stock and ledger.
 */
'use strict';

const { withTransaction } = require('../database/db-pg');
const { formatNumber } = require('../../utils/phoneFormatter');
const { hasPermission, checkDiscountAllowed } = require('../auth/permissions');
const { normalizeItems, stockMap, productIdOf, OrderInputError, toNum, r2 } = require('./order-items');
const { applyStockChange, setLocal } = require('./stock');
const { parseJson } = require('../../utils/json');

const OPEN = ['pending', 'processing'];
const INACTIVE = ['cancelled', 'returned', 'merged'];
const STATUSES = ['ai_draft', 'pending', 'processing', 'shipped', 'delivered', 'cancelled', 'returned'];
const KEY_PATTERN = /^[A-Za-z0-9_.:-]{8,100}$/;
const METHODS = new Set(['cash', 'bkash', 'nagad', 'rocket', 'bank', 'card', 'other']);

const normAddr = (a) => String(a || 'UNSPECIFIED').trim().toLowerCase().replace(/\s+/g, ' ');
const money = (v, label) => {
    if (v === undefined || v === null || v === '') return 0;
    const n = toNum(v);
    if (!Number.isFinite(n) || n < 0 || n > 10_000_000) throw new OrderInputError(`${label} is invalid.`);
    return r2(n);
};
const paymentStatusFor = (paid, total) => (paid >= total - 0.004 && total > 0 ? 'paid' : (paid > 0.004 ? 'partial' : 'pending'));
const ownTotal = ({ subtotal, delivery, packaging, discount }) => r2(subtotal + delivery + packaging - discount);

const loadCatalog = async (client, items) => {
    const ids = [...new Set((items || []).map(productIdOf).filter(Boolean))];
    if (!ids.length) return new Map();
    const { rows } = await client.query(
        'SELECT id, name, unit_price, variants FROM intelligent_product_catalog WHERE id = ANY($1::int[])', [ids]
    );
    return new Map(rows.map((r) => [Number(r.id), { ...r, unit_price: r.unit_price === null ? null : Number(r.unit_price) }]));
};

const addLog = (client, orderId, action, from, to, note) => client.query(
    'INSERT INTO order_logs (order_id, action, from_status, to_status, note) VALUES ($1, $2, $3, $4, $5)',
    [orderId, action, from, to, note]
);

/** Insert-or-update the customer (never touches previous_due) and lock the row. */
const upsertCustomer = async (client, { number, name, address, addressTag = 'Home', tenantId = null }) => {
    await client.query(
        `INSERT INTO customers (tenant_id, name, number, address, saved_addresses, created_at)
         VALUES ($1, $2, $3, $4, $5, NOW())
         ON CONFLICT (number) DO NOTHING`,
        [tenantId, name || 'New Customer', number, address || null,
            JSON.stringify(address ? [{ tag: addressTag, address }] : [])]
    );
    const { rows } = await client.query('SELECT * FROM customers WHERE number = $1 FOR UPDATE', [number]);
    const cust = rows[0];
    const updates = [];
    const params = [];
    if (name && name !== cust.name && !['New Customer', 'সম্মানিত ক্রেতা'].includes(name)) { params.push(name); updates.push(`name = $${params.length}`); }
    if (address && address !== cust.address) { params.push(address); updates.push(`address = $${params.length}`); }
    if (address) {
        const saved = parseJson(cust.saved_addresses, []);
        const list = Array.isArray(saved) ? saved : [];
        const i = list.findIndex((a) => a && a.tag === addressTag);
        if (i > -1) list[i] = { ...list[i], address }; else list.push({ tag: addressTag, address });
        params.push(JSON.stringify(list));
        updates.push(`saved_addresses = $${params.length}::jsonb`);
    }
    if (updates.length) {
        params.push(cust.id);
        await client.query(`UPDATE customers SET ${updates.join(', ')} WHERE id = $${params.length}`, params);
    }
    return cust;
};

const recordPayment = async (client, { orderId, amount, method, key, user, note }) => {
    await client.query(
        `INSERT INTO order_payments (order_id, amount, method, notes, idempotency_key, created_by, kind)
         VALUES ($1, $2, $3, $4, $5, $6, 'payment')`,
        [orderId, amount, method, note, key, user && user.userId ? user.userId : null]
    );
    const { rows } = await client.query(
        `UPDATE orders SET amount_paid = round(coalesce(amount_paid, 0) + $2, 2) WHERE id = $1 RETURNING amount_paid, total_amount`,
        [orderId, amount]
    );
    await client.query('UPDATE orders SET payment_status = $2 WHERE id = $1',
        [orderId, paymentStatusFor(Number(rows[0].amount_paid), Number(rows[0].total_amount))]);
};

/**
 * Create an order (or add to the customer's open order for the same address).
 * @param {object} input
 * @param {'oms'|'fish'|'ai'} input.source
 * @param {{number:string, name?:string, address?:string, addressTag?:string}} input.customer
 * @param {object[]} input.items
 * @param {number} [input.deliveryCharge] [input.packagingCharge] [input.discount]
 * @param {{amount:number, method?:string}} [input.downPayment]
 * @param {string} [input.notes] [input.idempotencyKey]
 * @param {boolean} [input.allowMerge=true]
 * @param {{userId?:string, role:string, tenantId?:string}} input.user
 */
const createOrder = async (input) => {
    const { source = 'oms', customer = {}, items: rawItems, notes = '', idempotencyKey = null, allowMerge = true, user,
        sourceMessageId = null, needsReview = false } = input;
    const number = formatNumber(String(customer.number || '').trim());
    if (!number) throw new OrderInputError('Customer number is required.');
    if (require('../messaging/source-policy').looksLikeGroupKey(number)) {
        throw new OrderInputError('Orders belong to a customer, not to a WhatsApp group chat.', 400, 'group_chat');
    }
    if (idempotencyKey !== null && idempotencyKey !== undefined && !KEY_PATTERN.test(String(idempotencyKey))) {
        throw new OrderInputError('Invalid idempotency_key.');
    }
    const delivery = money(input.deliveryCharge, 'Delivery charge');
    const packaging = money(input.packagingCharge, 'Packaging charge');
    const discount = money(input.discount, 'Discount');
    const down = input.downPayment && toNum(input.downPayment.amount) > 0 ? money(input.downPayment.amount, 'Paid amount') : 0;
    const method = String((input.downPayment && input.downPayment.method) || 'cash').toLowerCase();
    if (down && !METHODS.has(method)) throw new OrderInputError(`Unknown payment method "${method}".`);
    const status = input.status || 'pending';
    if (!['pending', 'ai_draft'].includes(status)) throw new OrderInputError('New orders start as pending (or ai_draft).');

    return withTransaction(async (client) => {
        if (user && user.userId) await setLocal(client, 'app.user_id', user.userId);

        // AI drafts: one draft per WhatsApp message, however often the message is processed (B-3)
        if (sourceMessageId) {
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`order-msg:${sourceMessageId}`]);
            const prior = await client.query('SELECT * FROM orders WHERE source_message_id = $1', [String(sourceMessageId)]);
            if (prior.rows[0]) return { order: prior.rows[0], replayed: true, merged: false, customerNumber: prior.rows[0].customer_number };
        }
        if (idempotencyKey) {
            await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`order-create:${idempotencyKey}`]);
            const prior = await client.query(
                'SELECT o.* FROM order_create_keys k JOIN orders o ON o.id = k.order_id WHERE k.idempotency_key = $1', [idempotencyKey]
            );
            if (prior.rows[0]) return { order: prior.rows[0], replayed: true, merged: false, customerNumber: prior.rows[0].customer_number };
        }

        await upsertCustomer(client, { number, name: customer.name, address: customer.address, addressTag: customer.addressTag, tenantId: (user && user.tenantId) || null });

        const catalog = await loadCatalog(client, rawItems);
        const canOverridePrice = !!(user && hasPermission(user.role, 'order.discount'));
        const { items, subtotal, overrides } = normalizeItems(rawItems, catalog, { canOverridePrice });

        // Open order for the same address -> add into it (one shipment), never a debt chain
        let target = null;
        if (allowMerge && status === 'pending') {
            const { rows } = await client.query(
                `SELECT * FROM orders WHERE customer_number = $1 AND status = ANY($2::text[])
                 ORDER BY id DESC FOR UPDATE`, [number, OPEN]
            );
            target = rows.find((o) => normAddr(o.shipping_address) === normAddr(customer.address)) || null;
        }

        // Discount cap applies to the discount this request adds, against the items it adds
        if (user) {
            const capErr = checkDiscountAllowed(user.role, discount, subtotal);
            if (capErr) throw new OrderInputError(capErr, 403, 'DISCOUNT_LIMIT');
        }

        let order;
        let merged = false;
        if (target) {
            merged = true;
            const oldItems = parseJson(target.items, []);
            const allItems = [...oldItems, ...items.map((it) => ({ ...it, addedAt: new Date().toISOString() }))];
            const allSubtotal = r2(allItems.reduce((s, it) => s + (toNum(it.lineTotal ?? it.itemTotal) || (toNum(it.price) || 0) * (toNum(it.qty) || 1)), 0));
            const newDelivery = delivery > 0 ? delivery : Number(target.delivery_charge) || 0;
            const newPackaging = r2((Number(target.packaging_charge) || 0) + packaging);
            const newDiscount = r2((Number(target.discount) || 0) + discount);
            const total = ownTotal({ subtotal: allSubtotal, delivery: newDelivery, packaging: newPackaging, discount: newDiscount }) + (Number(target.due_added) || 0);
            if (total < 0) throw new OrderInputError('Discount is larger than the order.');
            const { rows } = await client.query(
                `UPDATE orders SET items = $2::jsonb, total_amount = $3, delivery_charge = $4, packaging_charge = $5, discount = $6,
                        order_notes = CASE WHEN $7 = '' THEN order_notes ELSE coalesce(order_notes, '') || E'\\n' || $7 END,
                        payment_status = $8
                  WHERE id = $1 RETURNING *`,
                [target.id, JSON.stringify(allItems), r2(total), newDelivery, newPackaging, newDiscount, String(notes || ''),
                    paymentStatusFor(Number(target.amount_paid) || 0, r2(total))]
            );
            order = rows[0];
            await addLog(client, order.id, 'items_added', target.status, target.status,
                `➕ ${items.length} item(s) added (৳${subtotal}) to the open order for the same address (${source}).`);
        } else {
            const total = ownTotal({ subtotal, delivery, packaging, discount });
            if (total < 0) throw new OrderInputError('Discount is larger than the order.');
            const { rows } = await client.query(
                `INSERT INTO orders (tenant_id, customer_number, status, total_amount, amount_paid, payment_status, items,
                                     delivery_charge, packaging_charge, discount, due_added, order_notes, shipping_address, order_source,
                                     source_message_id, needs_review, created_at)
                 VALUES ($1, $2, $3, $4, 0, 'pending', $5::jsonb, $6, $7, $8, 0, $9, $10, $11, $12, $13, NOW()) RETURNING *`,
                [(user && user.tenantId) || null, number, status, total, JSON.stringify(items), delivery, packaging, discount,
                    String(notes || ''), customer.address || null, source, sourceMessageId ? String(sourceMessageId) : null, !!needsReview]
            );
            order = rows[0];
            await addLog(client, order.id, 'creation', 'none', status, `🆕 ${source === 'fish' ? 'Fish order' : 'Order'} created for ${number} (৳${total}).`);
        }
        if (overrides.length) {
            await addLog(client, order.id, 'price_override', order.status, order.status,
                `💲 Price set by staff: ${overrides.map((o) => `${o.name} ৳${o.givenPrice} (catalog ৳${o.catalogPrice})`).join(', ')}`);
        }

        // Stock: confirmed orders take stock now (fish: gross weight). AI drafts take nothing yet.
        if (status !== 'ai_draft') {
            await applyStockChange(client, new Map(), stockMap(items), { orderId: order.id, context: 'create', reason: `order #${order.id}` });
        }

        if (down > 0) {
            await recordPayment(client, { orderId: order.id, amount: down, method, key: idempotencyKey ? `${idempotencyKey}:down` : null, user, note: 'Paid with the order' });
        }
        if (idempotencyKey) {
            await client.query('INSERT INTO order_create_keys (idempotency_key, order_id) VALUES ($1, $2)', [idempotencyKey, order.id]);
        }
        const { rows: fresh } = await client.query('SELECT * FROM orders WHERE id = $1', [order.id]);
        return { order: fresh[0], merged, replayed: false, customerNumber: number, addedItems: items, addedSubtotal: subtotal };
    });
};

/**
 * Change an order's status. Stock follows active <-> inactive; the ledger follows by trigger.
 * Delivery moves no money. Legacy merged ancestors of a cancelled order can be re-activated.
 */
const changeStatus = async ({ orderId, status, trackingId = null, reactivateOrderIds = [], user }) => {
    const id = Number(orderId);
    if (!STATUSES.includes(status)) throw new OrderInputError(`Unknown status "${status}".`);
    return withTransaction(async (client) => {
        if (user && user.userId) await setLocal(client, 'app.user_id', user.userId);
        const { rows } = await client.query(
            `SELECT o.*, COALESCE(o.shipping_address, c.address) AS customer_address
               FROM orders o LEFT JOIN customers c ON c.number = o.customer_number WHERE o.id = $1 FOR UPDATE OF o`, [id]
        );
        const order = rows[0];
        if (!order) throw new OrderInputError('Order not found', 404, 'not_found');
        const oldStatus = order.status;
        if (oldStatus === 'merged') throw new OrderInputError('This order was merged into another order; change that order instead.', 409, 'merged');
        if (['processing', 'shipped', 'delivered'].includes(status) && !order.customer_address) {
            throw new OrderInputError(`Shipping address required before moving to ${status}`);
        }
        if (status === 'ai_draft' && oldStatus !== 'ai_draft') throw new OrderInputError('An order cannot go back to draft.');
        // A draft is confirmed (-> pending, via confirmDraft) or rejected (-> cancelled); it never skips to shipping
        if (oldStatus === 'ai_draft' && !['pending', 'cancelled'].includes(status)) {
            throw new OrderInputError('Confirm the AI draft first (it becomes pending), or cancel it.', 409, 'draft');
        }
        if (oldStatus === 'ai_draft' && status === 'pending' && order.needs_review) {
            throw new OrderInputError('This AI draft has items without a catalog match or price. Fix them before confirming.', 409, 'needs_review');
        }

        const items = parseJson(order.items, []);
        const wasActive = !INACTIVE.includes(oldStatus) && oldStatus !== 'ai_draft';
        const isActive = !INACTIVE.includes(status) && status !== 'ai_draft';
        if (wasActive && !isActive) {
            await applyStockChange(client, stockMap(items), new Map(), { orderId: id, context: 'cancel', reason: `order #${id} ${status}` });
        } else if (!wasActive && isActive) {
            await applyStockChange(client, new Map(), stockMap(items), { orderId: id, context: 'reactivate', reason: `order #${id} ${status}` });
        }

        const own = r2((Number(order.total_amount) || 0) - (Number(order.due_added) || 0));
        if (status === 'delivered' && oldStatus !== 'delivered') {
            await client.query('UPDATE customers SET lifetime_value = coalesce(lifetime_value, 0) + $2 WHERE number = $1', [order.customer_number, own]);
        } else if (oldStatus === 'delivered' && !isActive) {
            await client.query('UPDATE customers SET lifetime_value = greatest(0, coalesce(lifetime_value, 0) - $2) WHERE number = $1', [order.customer_number, own]);
        }

        await client.query(
            'UPDATE orders SET status = $2, tracking_id = coalesce($3, tracking_id) WHERE id = $1', [id, status, trackingId]
        );
        await addLog(client, id, 'status_change', oldStatus, status, `Order status moved from ${oldStatus} to ${status}`);

        // Legacy merged ancestors (pre-B-2 merges): cancel them with the master or re-activate selected ones
        const reactivated = [];
        if (!isActive && wasActive) {
            const { rows: ancestors } = await client.query(
                `WITH RECURSIVE anc AS (
                    SELECT * FROM orders WHERE debt_source_order_id = $1 AND status = 'merged'
                    UNION ALL
                    SELECT o.* FROM orders o JOIN anc a ON o.debt_source_order_id = a.id WHERE o.status = 'merged'
                 ) SELECT * FROM anc`, [id]
            );
            const wanted = new Set((reactivateOrderIds || []).map(String));
            for (const anc of ancestors) {
                if (wanted.has(String(anc.id))) {
                    const keep = parseJson(anc.items, []).filter((it) => {
                        const src = String(it.mergedFrom || anc.id);
                        return src === String(anc.id) || wanted.has(src);
                    });
                    const sub = keep.reduce((s, it) => s + (toNum(it.lineTotal ?? it.itemTotal) || (toNum(it.price) || 0) * (toNum(it.qty) || 1)), 0);
                    const total = ownTotal({ subtotal: sub, delivery: Number(anc.delivery_charge) || 0, packaging: Number(anc.packaging_charge) || 0, discount: Number(anc.discount) || 0 });
                    await client.query(
                        `UPDATE orders SET items = $2::jsonb, total_amount = $3, due_added = 0, debt_source_order_id = NULL,
                                is_debt_transferred = 0, status = 'pending' WHERE id = $1`,
                        [anc.id, JSON.stringify(keep), Math.max(0, total)]
                    );
                    await applyStockChange(client, new Map(), stockMap(keep), { orderId: anc.id, context: 'reactivate', reason: `order #${anc.id} re-activated` });
                    await addLog(client, anc.id, 'unmerge', 'merged', 'pending', `🔄 Re-activated after master #${id} was ${status} (${keep.length} item(s)).`);
                    reactivated.push(anc.id);
                } else {
                    await client.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [anc.id]);
                    await addLog(client, anc.id, 'status_change', 'merged', 'cancelled', `🚫 Master order #${id} was ${status}.`);
                }
            }
        }
        const { rows: fresh } = await client.query('SELECT * FROM orders WHERE id = $1', [id]);
        return { order: fresh[0], oldStatus, reactivated };
    });
};

/**
 * Replace an order's items (manifest). Fish items may carry actualWeightKg: the actual weight then
 * replaces the gross estimate and the difference is a weight_adjustment (stock and ledger).
 */
const updateItems = async ({ orderId, items: rawItems, deliveryCharge, packagingCharge, discount, user }) => {
    const id = Number(orderId);
    return withTransaction(async (client) => {
        if (user && user.userId) await setLocal(client, 'app.user_id', user.userId);
        const { rows } = await client.query('SELECT * FROM orders WHERE id = $1 FOR UPDATE', [id]);
        const order = rows[0];
        if (!order) throw new OrderInputError('Order not found', 404, 'not_found');
        if (INACTIVE.includes(order.status)) throw new OrderInputError(`A ${order.status} order cannot be edited.`, 409, 'inactive');

        const oldItems = parseJson(order.items, []);
        const catalog = await loadCatalog(client, rawItems);
        // Keep the price an item was sold at unless a manager changes it
        const canOverridePrice = !!(user && hasPermission(user.role, 'order.discount'));
        const priced = rawItems.map((it) => {
            const before = oldItems.find((o) => o && it && o.id !== undefined && String(o.id) === String(it.id));
            // AI drafts are priced now (catalog price, or the price staff give an unmatched item)
            if (!before || canOverridePrice || order.status === 'ai_draft') return it;
            return before.kind === 'weight' || before.pricePerKg !== undefined
                ? { ...it, pricePerKg: before.pricePerKg, _keepPrice: true } : { ...it, price: before.price, _keepPrice: true };
        });
        const { items, subtotal } = normalizeItems(priced, catalog, { canOverridePrice });

        const delivery = deliveryCharge === undefined ? Number(order.delivery_charge) || 0 : money(deliveryCharge, 'Delivery charge');
        const packaging = packagingCharge === undefined ? Number(order.packaging_charge) || 0 : money(packagingCharge, 'Packaging charge');
        const disc = discount === undefined ? Number(order.discount) || 0 : money(discount, 'Discount');
        if (user && disc > (Number(order.discount) || 0)) {
            const capErr = checkDiscountAllowed(user.role, disc, subtotal);
            if (capErr) throw new OrderInputError(capErr, 403, 'DISCOUNT_LIMIT');
        }
        const own = ownTotal({ subtotal, delivery, packaging, discount: disc });
        if (own < 0) throw new OrderInputError('Discount is larger than the order.');
        const total = r2(own + (Number(order.due_added) || 0));

        const weighed = items.some((it) => it.actualWeightKg !== undefined);
        if (order.status !== 'ai_draft') {
            await applyStockChange(client, stockMap(oldItems), stockMap(items), {
                orderId: id, context: weighed ? 'weight' : 'edit', reason: weighed ? `actual weight, order #${id}` : `order #${id} edited`,
            });
        }
        if (weighed) await setLocal(client, 'app.ledger_entry_type', 'weight_adjustment');
        const { rows: upd } = await client.query(
            `UPDATE orders SET items = $2::jsonb, total_amount = $3, delivery_charge = $4, packaging_charge = $5, discount = $6,
                    payment_status = $7, needs_review = $8 WHERE id = $1 RETURNING *`,
            [id, JSON.stringify(items), total, delivery, packaging, disc, paymentStatusFor(Number(order.amount_paid) || 0, total),
                items.some((it) => !(it.lineTotal > 0))]
        );
        await setLocal(client, 'app.ledger_entry_type', '');
        await addLog(client, id, weighed ? 'weight_adjustment' : 'manifest', order.status, order.status,
            `${weighed ? '⚖️ Actual weights recorded' : '📝 Items updated'}: total ৳${Number(order.total_amount)} → ৳${total}`);
        return { order: upd[0], previousTotal: Number(order.total_amount), weighed };
    });
};

module.exports = { createOrder, changeStatus, updateItems, OrderInputError, paymentStatusFor };
