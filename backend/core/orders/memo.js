/**
 * memo.js — customer memo in Bangla, built from the ledger (Phase B-2).
 *
 * The memo answers four questions a customer actually has:
 *   আজকের অর্ডারের মোট          today's order (items + delivery + packaging − discount)
 *   পূর্বের বকেয়া / অগ্রিম জমা     what they owed (or had in credit) before this order — from the ledger
 *   পরিশোধ                       what they paid on this order
 *   সর্বমোট বকেয়া                 what they owe now = ledger balance
 * so  today's total + previous − paid = total due, always (all four come from one ledger).
 */
'use strict';

const { query } = require('../database/db-pg');
const { parseJson } = require('../../utils/json');
const { toNum, r2 } = require('./order-items');

const tk = (n) => `৳${Number(r2(n)).toLocaleString('en-US', { maximumFractionDigits: 2 })}`;
const kg = (n) => `${Number(n).toLocaleString('en-US', { maximumFractionDigits: 3 })} কেজি`;
const bnDate = (d) => new Date(d).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });

/** Item lines (fish weight items show weight × rate and the cutting when wanted). */
const itemLines = (items) => items.map((it) => {
    if (it.kind === 'weight' || it.pricePerKg !== undefined) {
        const weight = it.actualWeightKg ?? it.grossWeightKg;
        const label = it.actualWeightKg !== undefined ? 'ওজন (মাপা)' : 'ওজন';
        let line = `▫️ *${it.name}*\n   ${label}: ${kg(weight)} × ${tk(it.pricePerKg)}/কেজি = *${tk(it.lineTotal ?? it.itemTotal)}*`;
        if (it.showCuttingOnMemo !== false && it.cutStyle && it.cutStyle !== 'whole') {
            line += `\n   কাটিং: ${it.cutStyleLabel || it.cutStyle}${it.estimatedNetWeightKg ? ` (কাটার পর ~${kg(it.estimatedNetWeightKg)})` : ''}`;
        }
        return line;
    }
    const price = toNum(it.price) || 0;
    const qty = toNum(it.qty) || 1;
    const variant = it.variant && it.variant !== 'None' ? ` [${it.variant}]` : '';
    return `▫️ *${it.name}*${variant}\n   ${tk(price)} × ${qty} = *${tk(it.lineTotal ?? price * qty)}*`;
}).join('\n');

/**
 * Pure formatter (unit-tested).
 * @param {{order:object, customerName?:string, businessName?:string, previousBalance:number, paidOnOrder:number, balanceNow:number}} d
 */
const formatMemo = ({ order, customerName, businessName, previousBalance, paidOnOrder, balanceNow }) => {
    const items = parseJson(order.items, []);
    const subtotal = r2(items.reduce((s, it) => s + (toNum(it.lineTotal ?? it.itemTotal) || (toNum(it.price) || 0) * (toNum(it.qty) || 1)), 0));
    const delivery = Number(order.delivery_charge) || 0;
    const packaging = Number(order.packaging_charge) || 0;
    const discount = Number(order.discount) || 0;
    const todayTotal = r2(subtotal + delivery + packaging - discount);

    const L = [];
    L.push(`আসসালামু আলাইকুম *${customerName || 'সম্মানিত গ্রাহক'}*,`);
    L.push('আপনার অর্ডারের হিসাব নিচে দেওয়া হলো:');
    L.push('');
    L.push(`🧾 *অর্ডার নং:* #${order.id}`);
    L.push(`📅 *তারিখ:* ${bnDate(order.created_at || Date.now())}`);
    L.push('');
    L.push('🛒 *পণ্যের বিবরণ:*');
    L.push(itemLines(items));
    L.push('──────────────────');
    L.push(`পণ্যের দাম: ${tk(subtotal)}`);
    if (delivery > 0) L.push(`ডেলিভারি চার্জ: ${tk(delivery)}`);
    if (packaging > 0) L.push(`আইস বক্স / প্যাকেজিং: ${tk(packaging)}`);
    if (discount > 0) L.push(`ছাড়: −${tk(discount)}`);
    L.push(`*আজকের অর্ডারের মোট: ${tk(todayTotal)}*`);
    L.push('');
    if (previousBalance > 0.004) L.push(`📒 পূর্বের বকেয়া: + ${tk(previousBalance)}`);
    else if (previousBalance < -0.004) L.push(`💚 আগের অগ্রিম জমা: − ${tk(-previousBalance)}`);
    if (paidOnOrder > 0.004) L.push(`✅ পরিশোধ করেছেন: − ${tk(paidOnOrder)}`);
    L.push('──────────────────');
    if (balanceNow > 0.004) L.push(`📌 *সর্বমোট বকেয়া: ${tk(balanceNow)}*`);
    else if (balanceNow < -0.004) L.push(`💚 *আপনার অগ্রিম জমা আছে: ${tk(-balanceNow)}*`);
    else L.push('✅ *আপনার কোনো বকেয়া নেই। ধন্যবাদ!*');
    L.push('');
    L.push('কোনো প্রশ্ন থাকলে এই নম্বরে মেসেজ করুন।');
    L.push(`ধন্যবাদান্তে,${businessName ? `\n*${businessName}*` : ''}`);
    return { text: L.join('\n'), todayTotal, subtotal };
};

/**
 * Loads the numbers from the ledger. previousBalance = balance − everything posted for this order,
 * so the memo always adds up to the real balance.
 */
const buildOrderMemo = async (orderId) => {
    const { rows } = await query(
        `SELECT o.*, c.name AS customer_name, ledger_is_live() AS live FROM orders o
           LEFT JOIN customers c ON c.number = o.customer_number WHERE o.id = $1`, [orderId]
    );
    const order = rows[0];
    if (!order) return null;
    const profile = await query('SELECT company_name FROM business_profiles ORDER BY id LIMIT 1').catch(() => ({ rows: [] }));
    const businessName = profile.rows[0] && profile.rows[0].company_name;

    let previousBalance;
    let paidOnOrder;
    let balanceNow;
    if (order.live) {
        const sums = await query(
            `SELECT coalesce(sum(amount), 0) AS balance,
                    coalesce(sum(amount) FILTER (WHERE order_id = $2), 0) AS order_net,
                    coalesce(-sum(amount) FILTER (WHERE order_id = $2 AND entry_type IN ('payment', 'payment_adjustment')), 0) AS paid
               FROM customer_ledger_entries WHERE customer_number = $1`, [order.customer_number, order.id]
        );
        balanceNow = r2(Number(sums.rows[0].balance));
        paidOnOrder = r2(Number(sums.rows[0].paid));
        previousBalance = r2(balanceNow - Number(sums.rows[0].order_net));
    } else {
        // Before the ledger cutover: order-level numbers only
        paidOnOrder = Number(order.amount_paid) || 0;
        previousBalance = Number(order.due_added) || 0;
        balanceNow = r2((Number(order.total_amount) || 0) - paidOnOrder);
    }
    const memo = formatMemo({ order, customerName: order.customer_name, businessName, previousBalance, paidOnOrder, balanceNow });
    return { ...memo, order, previousBalance, paidOnOrder, balanceNow };
};

module.exports = { formatMemo, buildOrderMemo };
