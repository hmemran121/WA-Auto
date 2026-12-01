/**
 * order-items.js — one item model for OMS (unit) and fish (weight) orders, priced on the server
 * (Phase B-2).
 *
 * Pricing rule:
 *   - an item that points to a catalog product with a numeric unit_price (or a variant with a
 *     numeric price) is priced from the catalog;
 *   - a different client price is accepted only from users with `order.discount` (manager /
 *     superadmin) and is recorded as an override; operators get the catalog price (they bargain
 *     through the capped discount instead);
 *   - custom items (no product, or no numeric catalog price) keep the client price.
 *
 * Stored item shapes stay compatible with the existing UI:
 *   unit   { id, productId, name, variant, qty, price, lineTotal, stockQty, priceSource }
 *   weight { ...fish fields (grossWeightKg, pricePerKg, cutStyle, itemTotal…), productId, stockQty,
 *            actualWeightKg?, lineTotal, priceSource }
 * stockQty is what the order took from stock (units, or kg gross / actual weight).
 */
'use strict';

const fishService = require('../../modules/fish-business/fish-service');

class OrderInputError extends Error {
    constructor(message, status = 400, code = 'invalid_order') {
        super(message);
        this.status = status;
        this.code = code;
    }
}

const r2 = (n) => Math.round(n * 100) / 100;
const r3 = (n) => Math.round(n * 1000) / 1000;
const toNum = (v) => {
    if (v === null || v === undefined || v === '') return NaN;
    if (typeof v === 'number') return v;
    const s = String(v).replace(/[৳,\s]/g, '').replace(/^tk/i, '');
    return /^-?\d+(\.\d+)?$/.test(s) ? Number(s) : NaN;
};
const positiveInt = (v) => {
    const n = Number(v);
    return Number.isInteger(n) && n > 0 ? n : null;
};

/** Variant name exactly as the stock engine / product_stock_map derive it. */
const variantNameOf = (v, i) => String((v.name && String(v.name).trim())
    || (v.type && v.value ? `${v.type}: ${v.value}` : (v.value || v.type || v.sku || `Variant ${i + 1}`))).trim();

const variantList = (variants) => {
    let v = variants;
    if (typeof v === 'string') { try { v = JSON.parse(v); } catch { v = []; } }
    return Array.isArray(v) ? v : (v && Array.isArray(v.items) ? v.items : []);
};

const isWeightItem = (it) => it && (it.grossWeightKg !== undefined || it.pricePerKg !== undefined || it.actualWeightKg !== undefined);

/** Product id an item refers to (fish: productId; OMS: numeric id). */
const productIdOf = (it) => positiveInt(it.productId) || (isWeightItem(it) ? null : positiveInt(it.id));

/**
 * @param {object[]} rawItems
 * @param {Map<number, {id:number, name:string, unit_price:number|null, variants:any}>} catalog
 * @param {{canOverridePrice:boolean}} opts
 * @returns {{items:object[], subtotal:number, overrides:object[]}}
 */
const normalizeItems = (rawItems, catalog, { canOverridePrice = false } = {}) => {
    if (!Array.isArray(rawItems) || rawItems.length === 0) throw new OrderInputError('At least one item is required.');
    if (rawItems.length > 200) throw new OrderInputError('Too many items.');
    const overrides = [];

    const items = rawItems.map((input, idx) => {
        if (!input || typeof input !== 'object') throw new OrderInputError(`Item ${idx + 1} is invalid.`);
        // _keepPrice: an item already on the order keeps the price it was sold at (manifest edits)
        const { _keepPrice: keepPrice = false, ...raw } = input;
        const productId = productIdOf(raw);
        const product = productId ? catalog.get(productId) : null;
        const variant = String(raw.variantName || raw.variant || '').trim();
        const name = String(raw.name || (product && product.name) || (isWeightItem(raw) ? 'মাছ / পণ্য' : 'Item')).slice(0, 255);

        // Catalog price (variant price wins when it is numeric)
        let catalogPrice = null;
        if (product) {
            if (variant) {
                const vs = variantList(product.variants);
                const match = vs.find((v, i) => v && typeof v === 'object' && variantNameOf(v, i) === variant);
                const vp = match ? toNum(match.price) : NaN;
                if (Number.isFinite(vp) && vp > 0) catalogPrice = vp;
            }
            if (catalogPrice === null && product.unit_price !== null && product.unit_price !== undefined && Number(product.unit_price) > 0) {
                catalogPrice = Number(product.unit_price);
            }
        }
        const clientPrice = toNum(isWeightItem(raw) ? (raw.pricePerKg ?? raw.price) : raw.price);
        let unitPrice;
        let priceSource;
        if (catalogPrice !== null) {
            if (Number.isFinite(clientPrice) && Math.abs(clientPrice - catalogPrice) > 0.004 && (canOverridePrice || keepPrice)) {
                unitPrice = clientPrice;
                priceSource = keepPrice ? (raw.priceSource || 'kept') : 'override';
                if (!keepPrice) overrides.push({ name, productId, catalogPrice, givenPrice: clientPrice });
            } else {
                unitPrice = catalogPrice;
                priceSource = 'catalog';
            }
        } else {
            if (!Number.isFinite(clientPrice) || clientPrice < 0) throw new OrderInputError(`Item "${name}" needs a valid price.`);
            unitPrice = clientPrice;
            priceSource = 'client';
        }
        if (unitPrice > 10_000_000) throw new OrderInputError(`Item "${name}" price is too large.`);

        if (isWeightItem(raw)) {
            const gross = toNum(raw.grossWeightKg ?? raw.qty);
            if (!Number.isFinite(gross) || gross <= 0 || gross > 10_000) throw new OrderInputError(`Item "${name}" needs a weight in kg.`);
            const actual = raw.actualWeightKg !== undefined && raw.actualWeightKg !== null && raw.actualWeightKg !== '' ? toNum(raw.actualWeightKg) : null;
            if (actual !== null && (!Number.isFinite(actual) || actual <= 0 || actual > 10_000)) throw new OrderInputError(`Item "${name}" actual weight is invalid.`);
            const weight = actual !== null ? actual : gross;
            const [calc] = fishService.calculateHybridOrder({
                items: [{ ...raw, grossWeightKg: weight, pricePerKg: unitPrice }],
            }).items;
            return {
                ...calc,
                id: raw.id || calc.id,
                productId,
                grossWeightKg: r3(gross),
                ...(actual !== null ? { actualWeightKg: r3(actual) } : {}),
                pricePerKg: unitPrice,
                lineTotal: calc.itemTotal,
                stockQty: r3(weight),
                kind: 'weight',
                priceSource,
                // AI draft review markers survive (B-3); cleared once the item is priced
                ...(raw.aiText ? { aiText: raw.aiText } : {}),
                ...(raw.aiUnmatched && !(calc.itemTotal > 0) ? { aiUnmatched: true, aiCandidates: raw.aiCandidates } : {}),
                ...(raw.mergedFrom ? { mergedFrom: raw.mergedFrom } : {}),
            };
        }

        const qty = toNum(raw.qty ?? 1);
        if (!Number.isFinite(qty) || qty <= 0 || qty > 100_000) throw new OrderInputError(`Item "${name}" needs a quantity.`);
        const lineTotal = r2(unitPrice * qty);
        return {
            ...raw,
            id: raw.id ?? productId,
            productId,
            name,
            ...(variant ? { variant } : {}),
            qty,
            price: unitPrice,
            lineTotal,
            stockQty: qty,
            kind: 'unit',
            priceSource,
            ...(raw.aiUnmatched && !(lineTotal > 0) ? {} : { aiUnmatched: undefined, aiCandidates: undefined }),
        };
    });

    const subtotal = r2(items.reduce((s, it) => s + it.lineTotal, 0));
    return { items, subtotal, overrides };
};

/** Stock taken per (productId, variant) by a list of stored items. */
const stockMap = (items) => {
    const m = new Map();
    (items || []).forEach((it) => {
        const pid = positiveInt(it.productId) || (it.kind === 'weight' || isWeightItem(it) ? null : positiveInt(it.id));
        if (!pid) return;
        const qty = toNum(it.stockQty ?? (isWeightItem(it) ? (it.actualWeightKg ?? it.grossWeightKg) : it.qty ?? 1));
        if (!Number.isFinite(qty) || qty === 0) return;
        const variant = String(it.variantName || it.variant || '').trim() || null;
        const key = `${pid}|${variant || ''}`;
        const prev = m.get(key) || { productId: pid, variant, qty: 0 };
        prev.qty = r3(prev.qty + qty);
        m.set(key, prev);
    });
    return m;
};

module.exports = { normalizeItems, stockMap, productIdOf, variantNameOf, variantList, isWeightItem, OrderInputError, toNum, r2, r3 };
