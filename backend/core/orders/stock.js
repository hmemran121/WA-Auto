/**
 * stock.js — change catalog stock inside the caller's transaction, with a labelled movement
 * (Phase B-2). The catalog trigger writes the stock_movements row; this sets its type / reason /
 * order through transaction-local settings, so the history says *why* stock moved.
 * Same variant matching as the legacy stock engine (db.js _adjustStockInternal).
 */
'use strict';

const { variantList, variantNameOf, r3 } = require('./order-items');

const setLocal = (client, key, value) => client.query('SELECT set_config($1, $2, true)', [key, value == null ? '' : String(value)]);

/**
 * @param {import('pg').ClientBase} client
 * @param {{productId:number, variant?:string|null, delta:number, movement:string, orderId?:number|null, reason?:string}} change
 *   delta: + adds to stock, − takes from stock
 * @returns {Promise<boolean>} false when the product does not exist (custom item)
 */
const applyStockDelta = async (client, { productId, variant = null, delta, movement, orderId = null, reason = '' }) => {
    if (!delta) return true;
    const { rows } = await client.query(
        'SELECT stock_quantity, variants FROM intelligent_product_catalog WHERE id = $1 FOR UPDATE', [productId]
    );
    if (!rows[0]) return false;
    const product = rows[0];

    let newStock = r3((Number(product.stock_quantity) || 0) + delta);
    let newVariants = product.variants;
    if (variant) {
        const raw = typeof product.variants === 'string' ? JSON.parse(product.variants || '[]') : (product.variants || []);
        const list = variantList(raw).map((v) => (v && typeof v === 'object' ? { ...v } : v));
        let matched = false;
        list.forEach((v, i) => {
            if (!matched && v && typeof v === 'object' && variantNameOf(v, i) === variant) {
                v.stock = r3((parseFloat(v.stock) || 0) + delta);
                matched = true;
            }
        });
        if (matched) {
            newVariants = Array.isArray(raw) ? list : { ...raw, items: list };
            newStock = r3(list.reduce((s, v) => s + (v && typeof v === 'object' ? (parseFloat(v.stock) || 0) : 0), 0));
        }
    }

    await setLocal(client, 'app.stock_movement', movement);
    await setLocal(client, 'app.stock_reason', reason);
    await setLocal(client, 'app.stock_order_id', orderId);
    await client.query(
        'UPDATE intelligent_product_catalog SET stock_quantity = $2, variants = $3::jsonb WHERE id = $1',
        [productId, newStock, JSON.stringify(newVariants ?? [])]
    );
    await setLocal(client, 'app.stock_movement', '');
    await setLocal(client, 'app.stock_reason', '');
    await setLocal(client, 'app.stock_order_id', '');
    return true;
};

/**
 * Applies the difference between two stock maps (see order-items.stockMap).
 * @param {'create'|'edit'|'weight'|'cancel'|'reactivate'} context
 */
const applyStockChange = async (client, beforeMap, afterMap, { orderId, context, reason }) => {
    const keys = new Set([...beforeMap.keys(), ...afterMap.keys()]);
    for (const key of keys) {
        const before = beforeMap.get(key);
        const after = afterMap.get(key);
        const ref = after || before;
        const taken = r3((after ? after.qty : 0) - (before ? before.qty : 0)); // more taken from stock => negative delta
        if (taken === 0) continue;
        const movement = context === 'weight' ? 'weight_adjustment' : (taken > 0 ? 'order_deduct' : 'order_return');
        await applyStockDelta(client, { productId: ref.productId, variant: ref.variant, delta: -taken, movement, orderId, reason });
    }
};

module.exports = { applyStockDelta, applyStockChange, setLocal };
