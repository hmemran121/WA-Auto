/**
 * money.js — single place to turn user/legacy money input into a NUMERIC-safe value.
 *
 * Accepts numbers or strings such as '৳1,880', '1880.50', 'Tk 500', ' 300 '.
 * Returns a finite number rounded to 2 decimals, or `fallback` (default null) if the input
 * has no usable number. Never returns NaN, so it is always safe to bind to a NUMERIC column.
 */
'use strict';

const toMoney = (value, fallback = null) => {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value * 100) / 100 : fallback;
    const cleaned = String(value).replace(/[^0-9.-]/g, '');
    if (!/^-?\d+(\.\d+)?$/.test(cleaned) && !/^-?\.\d+$/.test(cleaned)) return fallback;
    const num = Number(cleaned);
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : fallback;
};

module.exports = { toMoney };
