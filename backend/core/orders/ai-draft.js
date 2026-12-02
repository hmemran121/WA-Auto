/**
 * ai-draft.js — turn what the AI extracted from a chat into an `ai_draft` order (Phase B-3).
 *
 * Locked rule (Q4): the LLM supplies ONLY items, quantities and the address. Everything with money
 * in it is ignored: prices come from the catalog (unit_price / variant price, via OrderService),
 * there are no AI discounts or delivery charges, and the reply to the customer never states a total.
 * The draft takes no stock and posts nothing to the ledger until staff confirm it.
 */
'use strict';

const { query } = require('../database/db-pg');
const orderService = require('./order-service');
const { variantList, variantNameOf, toNum } = require('./order-items');
const { hasColumn } = require('../database/schema-cache');

const BN_DIGITS = { '০': '0', '১': '1', '২': '2', '৩': '3', '৪': '4', '৫': '5', '৬': '6', '৭': '7', '৮': '8', '৯': '9' };
const bnToAscii = (s) => String(s || '').replace(/[০-৯]/g, (d) => BN_DIGITS[d]);

/** lowercase, Bangla digits -> ASCII, punctuation -> space, collapsed */
const normName = (s) => bnToAscii(s).normalize('NFC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').replace(/\s+/g, ' ').trim();

const tokens = (s) => new Set(normName(s).split(' ').filter((t) => t.length > 1));

/** 0..1 similarity between an extracted name and a catalog name */
const nameScore = (a, b) => {
    const x = normName(a);
    const y = normName(b);
    if (!x || !y) return 0;
    if (x === y) return 1;
    let score = 0;
    if (y.includes(x) || x.includes(y)) {
        score = 0.6 + 0.35 * (Math.min(x.length, y.length) / Math.max(x.length, y.length));
    }
    const ta = tokens(x);
    const tb = tokens(y);
    if (ta.size && tb.size) {
        let inter = 0;
        ta.forEach((t) => { if (tb.has(t)) inter += 1; });
        const coverage = inter / ta.size;           // how much of what the customer said is in the name
        const jaccard = inter / (ta.size + tb.size - inter);
        score = Math.max(score, 0.7 * coverage + 0.3 * jaccard);
    }
    return Math.round(score * 1000) / 1000;
};

const MIN_SCORE = 0.55;
const MARGIN = 0.08;

/** Best score of a said name against a product's name and its aliases (other local names). */
const productScore = (name, p) => {
    let best = nameScore(name, p.name);
    (Array.isArray(p.aliases) ? p.aliases : []).forEach((a) => {
        const s = nameScore(name, a);
        if (s > best) best = s;
    });
    return best;
};

/** Best catalog product for a name, or null when nothing (or several things) match well enough. */
const matchProduct = (name, catalog) => {
    const ranked = catalog
        .map((p) => ({ p, score: productScore(name, p) }))
        .filter((r) => r.score >= MIN_SCORE)
        .sort((a, b) => b.score - a.score);
    if (!ranked.length) return { product: null, candidates: [] };
    const [best, second] = ranked;
    if (second && best.score - second.score < MARGIN && best.score < 1) {
        return { product: null, candidates: ranked.slice(0, 3).map((r) => r.p.name) };
    }
    return { product: best.p, score: best.score, candidates: [] };
};

/** "2", "২ কেজি", "1.5kg", "500 gm", 3 -> { amount, unit: 'kg'|'pcs' } (grams become kg) */
const parseQuantity = (qty, unitHint) => {
    const text = bnToAscii(`${qty ?? ''} ${unitHint ?? ''}`).toLowerCase();
    const m = text.match(/(\d+(?:\.\d+)?)/);
    const amount = m ? Number(m[1]) : (typeof qty === 'number' ? qty : 1);
    if (/(^|[^a-z])(g|gm|gms|gram|grams)([^a-z]|$)|গ্রাম/.test(text) && !/kg|কেজি/.test(text)) return { amount: amount / 1000, unit: 'kg' };
    if (/kg|kilo|কেজি|কিলো/.test(text)) return { amount, unit: 'kg' };
    return { amount: amount > 0 ? amount : 1, unit: 'pcs' };
};

/**
 * Pure: extracted AI items -> OrderService items (money fields stripped) + review notes.
 * @param {object[]} extracted  e.g. [{ name, qty, unit, variant, product_id }]
 * @param {object[]} catalog     rows { id, name, unit_price, variants }
 */
const buildDraftItems = (extracted, catalog) => {
    const byId = new Map(catalog.map((p) => [Number(p.id), p]));
    const items = [];
    const unmatched = [];
    (Array.isArray(extracted) ? extracted : []).slice(0, 50).forEach((raw) => {
        if (!raw || typeof raw !== 'object') return;
        const said = String(raw.name || '').trim().slice(0, 200);
        const { amount, unit } = parseQuantity(raw.qty ?? raw.quantity ?? 1, raw.unit);
        if (!said && !raw.product_id && !raw.id) return;

        // An id from the LLM is used only if that product's name really matches what was said
        let product = null;
        const claimed = byId.get(Number(raw.product_id ?? raw.id));
        if (claimed && (!said || productScore(said, claimed) >= MIN_SCORE)) product = claimed;
        let candidates = [];
        if (!product && said) ({ product, candidates } = matchProduct(said, catalog));

        let variant = null;
        if (product && raw.variant) {
            const wanted = normName(raw.variant);
            const vs = variantList(product.variants);
            const hit = vs.map((v, i) => (v && typeof v === 'object' ? variantNameOf(v, i) : null)).find((n) => n && normName(n) === wanted);
            if (hit) variant = hit;
        }
        const priced = !!product && (Number(product.unit_price) > 0 || variant !== null);
        const base = {
            name: product ? product.name : said,
            aiText: said || undefined,
            ...(priced ? {} : { aiUnmatched: true, aiCandidates: candidates.length ? candidates : undefined }),
        };
        if (!priced) unmatched.push(said || (product && product.name));

        if (unit === 'kg') {
            items.push({ ...base, productId: product ? Number(product.id) : null, grossWeightKg: Math.round(amount * 1000) / 1000, pricePerKg: 0, cutStyle: 'whole' });
        } else {
            items.push({ ...base, id: product ? Number(product.id) : undefined, qty: amount, price: 0, ...(variant ? { variant } : {}) });
        }
    });
    return { items, unmatched };
};

/** Bangla reply for the customer: what we understood, no money, staff will send the bill. */
const draftReplyText = (order) => {
    const items = Array.isArray(order.items) ? order.items : [];
    const lines = items.map((it) => {
        const q = it.grossWeightKg !== undefined ? `${it.grossWeightKg} কেজি` : `${toNum(it.qty) || 1} টি`;
        return `▫️ ${it.name} — ${q}${it.variant ? ` (${it.variant})` : ''}`;
    });
    return [
        `✅ ধন্যবাদ! আপনার অর্ডারের অনুরোধ পেয়েছি (রেফারেন্স #${order.id})।`,
        '',
        '🛒 আমরা যা বুঝেছি:',
        ...lines,
        '',
        'আমাদের টিম দাম, স্টক ও ডেলিভারি চার্জ যাচাই করে মোট বিলসহ মেমো পাঠিয়ে দেবে। কিছু ভুল থাকলে এখানেই জানাবেন।',
    ].join('\n');
};

/**
 * Create (or return the existing) AI draft for one incoming WhatsApp message.
 * @returns {Promise<{order:object, replayed:boolean, unmatched:string[]}|null>} null when nothing usable was extracted
 */
const createAiDraft = async ({ customerNumber, customerName, address, extract, sourceMessageId }) => {
    const withAliases = await hasColumn('intelligent_product_catalog', 'aliases');
    const { rows: catalog } = await query(
        `SELECT id, name, unit_price, variants${withAliases ? ', aliases' : ''} FROM intelligent_product_catalog ORDER BY id LIMIT 5000`
    );
    const { items, unmatched } = buildDraftItems(extract && extract.items, catalog);
    if (!items.length) return null;

    const result = await orderService.createOrder({
        source: 'ai',
        status: 'ai_draft',
        customer: { number: customerNumber, name: customerName, address: address || undefined },
        items,
        // no AI money: delivery / discount / payment are set by staff when confirming
        deliveryCharge: 0,
        discount: 0,
        notes: `[AI draft] from WhatsApp${unmatched.length ? ` — needs review: ${unmatched.join(', ')}` : ''}`,
        sourceMessageId,
        needsReview: unmatched.length > 0,
        user: null,
    });
    return { order: result.order, replayed: result.replayed, unmatched };
};

/** Staff confirmation: optional edits (items / delivery / discount), then pending (stock + ledger). */
const confirmDraft = async ({ orderId, items, deliveryCharge, discount, packagingCharge, user }) => {
    if (items !== undefined || deliveryCharge !== undefined || discount !== undefined || packagingCharge !== undefined) {
        const { rows } = await query('SELECT items, status FROM orders WHERE id = $1', [orderId]);
        if (!rows[0]) throw new orderService.OrderInputError('Order not found', 404, 'not_found');
        if (rows[0].status !== 'ai_draft') throw new orderService.OrderInputError('Only AI drafts can be confirmed.', 409, 'not_draft');
        await orderService.updateItems({ orderId, items: items !== undefined ? items : rows[0].items, deliveryCharge, discount, packagingCharge, user });
    }
    const { rows } = await query('SELECT status FROM orders WHERE id = $1', [orderId]);
    if (!rows[0]) throw new orderService.OrderInputError('Order not found', 404, 'not_found');
    if (rows[0].status !== 'ai_draft') throw new orderService.OrderInputError('Only AI drafts can be confirmed.', 409, 'not_draft');
    return orderService.changeStatus({ orderId, status: 'pending', user });
};

module.exports = { createAiDraft, confirmDraft, buildDraftItems, draftReplyText, nameScore, productScore, matchProduct, parseQuantity, normName };
