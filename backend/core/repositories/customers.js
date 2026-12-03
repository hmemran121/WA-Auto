'use strict';
/**
 * Customers (contacts): create / sync / update / delete, saved addresses, AI status, scores and AI intel.
 * Ported from db.js in B-4.3 with the same names and result shapes (db.js re-exports these;
 * tests/integration/repo_customers.test.js pins them). Where db.js defined a function twice, the later
 * (live) definition is the one ported: getCustomerByNumber uses the number as given, and
 * updateCustomerTags stores the value as given (the frontend sends a JSON string).
 */
const { one, many, changes, query, withTransaction } = require('./base');
const { formatNumber } = require('../../utils/phoneFormatter');
const { parseJson } = require('../../utils/json');
const { looksLikeGroupKey } = require('../messaging/source-policy');

/** UPDATE customers SET <only the given fields> WHERE <key> = $n. Resolves the row count, or null if no field. */
const updateFields = async (pairs, where, key, ctx) => {
    const set = pairs.filter(([, v]) => v !== undefined);
    if (set.length === 0) return null;
    const params = set.map(([, v]) => v);
    params.push(key);
    const sql = `UPDATE customers SET ${set.map(([col], i) => `${col} = $${i + 1}`).join(', ')} WHERE ${where} = $${params.length}`;
    return changes(sql, params, ctx);
};

/** A duplicate number is ignored: { id: null }. */
const addCustomer = async (data, ctx) => {
    const { name, number, email, address, city, companyName, lastPurchase, saved_addresses = '[]' } = data;
    const row = await one(
        `INSERT INTO customers (name, number, email, address, city, company_name, last_purchase, saved_addresses)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT DO NOTHING RETURNING id`,
        [name, formatNumber(number), email, address, city, companyName, lastPurchase, saved_addresses],
        ctx,
    );
    return { id: row ? row.id : null };
};

/** Every customer with its groups (groupnames / groupids, comma separated). */
const getCustomers = async (ctx) => many(
    `SELECT c.*, GROUP_CONCAT(g.name) AS groupNames, GROUP_CONCAT(g.id) AS groupIds
     FROM customers c
     LEFT JOIN contact_groups cg ON c.id = cg.contact_id
     LEFT JOIN groups g ON cg.group_id = g.id
     GROUP BY c.id`,
    [],
    ctx,
);

const updateCustomer = async (id, data, ctx) => {
    const { name, number, email, address, city, companyName, lastPurchase, saved_addresses } = data;
    const n = await updateFields([
        ['name', name], ['number', number ? formatNumber(number) : undefined], ['email', email], ['address', address],
        ['city', city], ['company_name', companyName], ['last_purchase', lastPurchase], ['saved_addresses', saved_addresses],
    ], 'id', id, ctx);
    return n === null ? { success: true } : { success: true, changes: n };
};

/** The customer row (number used as given), or undefined. */
const getCustomerByNumber = async (number, ctx) => (await one('SELECT * FROM customers WHERE number = $1', [number], ctx)) || undefined;

/**
 * action 'add' (same address again: usage_count + 1, tag kept unless given), 'remove', 'verify'.
 * Resolves the number of saved addresses (an unknown customer starts from an empty list).
 */
const manageSavedAddress = async (number, action, addressData, ctx) => {
    const cleanNumber = formatNumber(number);
    const row = await one('SELECT saved_addresses FROM customers WHERE number = $1', [cleanNumber], ctx);
    let addresses = [];
    try { addresses = parseJson(row?.saved_addresses, []); } catch (e) { /* invalid JSON: start empty */ }
    const same = (a) => a.address.trim() === addressData.address.trim();

    if (action === 'add') {
        const existing = addresses.find(same);
        if (existing) {
            existing.tag = addressData.tag || existing.tag;
            existing.usage_count = (existing.usage_count || 0) + 1;
        } else {
            addresses.push({
                address: addressData.address.trim(),
                tag: addressData.tag || 'Home',
                is_verified: addressData.is_verified || false,
                usage_count: 1,
                created_at: new Date().toISOString(),
            });
        }
    } else if (action === 'remove') {
        addresses = addresses.filter((a) => !same(a));
    } else if (action === 'verify') {
        const target = addresses.find(same);
        if (target) target.is_verified = true;
    }

    await query('UPDATE customers SET saved_addresses = $1 WHERE number = $2', [JSON.stringify(addresses), cleanNumber], ctx);
    return { success: true, count: addresses.length };
};

const updateCustomerTags = async (id, tags, ctx) => {
    await query('UPDATE customers SET tags = $1 WHERE id = $2', [tags, id], ctx);
    return { success: true };
};

const updateCustomerScore = async (id, score, ctx) => {
    await query('UPDATE customers SET engagement_score = $1 WHERE id = $2', [score, id], ctx);
    return { success: true };
};

/** Memberships go too (also ON DELETE CASCADE). */
const deleteCustomer = async (id, ctx) => withTransaction(async (tx) => {
    await query('DELETE FROM customers WHERE id = $1', [id], tx);
    await query('DELETE FROM contact_groups WHERE contact_id = $1', [id], tx);
    return { success: true };
}, ctx);

const bulkDeleteCustomers = async (ids, ctx) => {
    if (!ids || ids.length === 0) return { success: true, deleted: 0 };
    const deleted = await changes(`DELETE FROM customers WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`, ids, ctx);
    return { success: true, deleted };
};

const isGenericName = (name) => !name || name === 'Unknown' || name === 'Guest' || name === 'Customer';

/**
 * Creates the customer of a WhatsApp number, or upgrades a generic stored name ('Unknown', 'Guest',
 * 'Customer') to a real one. Groups and non-numbers are never customers (core/messaging/source-policy.js).
 * Resolves { id, action: 'created' | 'updated_name' | 'none' | 'skipped' }.
 */
const syncCustomer = async (name, number, ctx) => {
    const cleanNumber = formatNumber(number);
    if (looksLikeGroupKey(cleanNumber) || !/^\d{6,}$/.test(String(cleanNumber || ''))) return { id: null, action: 'skipped' };

    const row = await one('SELECT * FROM customers WHERE number = $1', [cleanNumber], ctx);
    if (!row) {
        const created = await one('INSERT INTO customers (name, number) VALUES ($1, $2) RETURNING id', [name || 'Unknown', cleanNumber], ctx);
        return { id: created ? created.id : null, action: 'created' };
    }
    const newName = name || 'Unknown';
    if (!isGenericName(newName) && isGenericName(row.name || 'Unknown')) {
        await query('UPDATE customers SET name = $1 WHERE id = $2', [newName, row.id], ctx);
        return { id: row.id, action: 'updated_name' };
    }
    return { id: row.id, action: 'none' };
};

/**
 * AI-detected intel (an `extract` block is flattened in). Tags are merged with the stored ones; a 'lead'
 * with an address becomes a 'prospect' unless the AI gives a stage. The tag merge now finishes before the
 * promise resolves (the adapter version fired it in the background); its errors are still ignored.
 */
/** Tags are short snake_case words; at most Settings › Campaign Rules › max tags (default MAX_TAGS) per customer. */
const MAX_TAGS = 20;
const normalizeTag = (t) => String(t || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 30);
const mergeTags = (current, added, max = MAX_TAGS) => {
    const out = [];
    for (const t of [...(current || []), ...(added || [])]) {
        const n = normalizeTag(t);
        if (n && !out.includes(n)) out.push(n);
    }
    return out.slice(-(parseInt(max, 10) || MAX_TAGS)); // the newest win
};

/** Adds tags to a customer (by number); unknown numbers are ignored. */
const tagLimit = async () => {
    try { return (await require('../messaging/campaign-policy').getPolicy()).tracking.max_tags_per_customer; } catch (e) { return MAX_TAGS; }
};

const addCustomerTags = async (number, tags, ctx) => {
    const cleanNumber = formatNumber(number);
    const row = await one('SELECT tags FROM customers WHERE number = $1', [cleanNumber], ctx);
    if (!row) return false;
    let currentTags = [];
    try { currentTags = parseJson(row.tags, []); } catch (e) { /* invalid JSON: start empty */ }
    const newTags = mergeTags(Array.isArray(currentTags) ? currentTags : [], tags, await tagLimit());
    await query('UPDATE customers SET tags = $1 WHERE number = $2', [JSON.stringify(newTags), cleanNumber], ctx);
    return true;
};

const updateCustomerIntel = async (number, data, ctx) => {
    const cleanNumber = formatNumber(number);
    const merged = { ...data, ...(data.extract || {}) };
    const current = await one('SELECT lifecycle_stage, name, address, city FROM customers WHERE number = $1', [cleanNumber], ctx);

    let targetStage = merged.lifecycle_stage;
    const hasAddress = merged.address || (current && current.address);
    if (!targetStage && current && current.lifecycle_stage === 'lead' && hasAddress) targetStage = 'prospect';

    if (merged.tags && Array.isArray(merged.tags)) {
        try {
            const row = await one('SELECT tags FROM customers WHERE number = $1', [cleanNumber], ctx);
            if (row) {
                let currentTags = [];
                try { currentTags = parseJson(row.tags, []); } catch (e) { /* invalid JSON: start empty */ }
                const newTags = mergeTags(Array.isArray(currentTags) ? currentTags : [], merged.tags, await tagLimit());
                await query('UPDATE customers SET tags = $1 WHERE number = $2', [JSON.stringify(newTags), cleanNumber], ctx);
            }
        } catch (e) {
            console.error('[Customers] Tag merge failed:', e.message);
        }
    }

    const n = await updateFields([
        ['name', merged.name || undefined], ['email', merged.email || undefined], ['address', merged.address || undefined],
        ['city', merged.city || undefined], ['funnel_notes', merged.funnel_notes || undefined],
        ['sentiment_score', merged.sentiment_score], ['lifecycle_stage', targetStage || undefined],
    ], 'number', cleanNumber, ctx);
    if (n === null) return { success: true };
    return { success: true, changes: n, upgraded: targetStage && targetStage !== current?.lifecycle_stage };
};

/** Defaults to not paused / no handover for unknown numbers. */
const getCustomerAIStatus = async (number, ctx) => (await one(
    'SELECT ai_paused, handover_requested FROM customers WHERE number = $1', [formatNumber(number)], ctx,
)) || { ai_paused: 0, handover_requested: 0 };

const updateCustomerAIStatusByNumber = async (number, { ai_paused, handover_requested }, ctx) => {
    await updateFields([['ai_paused', ai_paused], ['handover_requested', handover_requested]], 'number', formatNumber(number), ctx);
    return { success: true };
};

const updateCustomerMetrics = async (number, metrics, ctx) => {
    await updateFields([
        ['interest_score', metrics.interest_score], ['price_sensitivity_score', metrics.price_sensitivity_score],
        ['loyalty_score', metrics.loyalty_score], ['engagement_score', metrics.engagement_score],
    ], 'number', formatNumber(number), ctx);
    return { success: true };
};

// ── Contact book: stats, history, duplicates, intelligence counters (part B) ──────────────────

/** Totals for the contacts page; COUNT values are strings (bigint) and the keys lower-case, as before. */
const getContactStats = async (ctx) => one(
    `SELECT
         (SELECT COUNT(*) FROM customers) AS totalContacts,
         (SELECT COUNT(*) FROM groups) AS totalGroups,
         (SELECT COUNT(*) FROM messages WHERE type = 'sent') AS sentCount,
         (SELECT COUNT(*) FROM messages WHERE type = 'received') AS receivedCount`,
    [],
    ctx,
);

const CONTACT_WITH_GROUPS = (where) => `
    SELECT c.*, GROUP_CONCAT(g.name) AS groupNames, GROUP_CONCAT(g.id) AS groupIds
    FROM customers c
    LEFT JOIN contact_groups cg ON c.id = cg.contact_id
    LEFT JOIN groups g ON cg.group_id = g.id
    WHERE ${where} = $1
    GROUP BY c.id`;

const lastMessages = (number, ctx) => many('SELECT * FROM messages WHERE number = $1 ORDER BY id DESC LIMIT 100', [number], ctx);

/** { contact (with groups), history (last 100 messages, newest first) }; rejects for an unknown id. */
const getContactHistory = async (contactId, ctx) => {
    const contact = await one(CONTACT_WITH_GROUPS('c.id'), [contactId], ctx);
    if (!contact) throw new Error('Customer not found');
    return { contact, history: await lastMessages(contact.number, ctx) };
};

/** Same by phone number; an unknown number gets { number, name: 'Anonymous', tags: '[]' }. */
const getContactHistoryByPhone = async (number, ctx) => {
    const contact = (await one(CONTACT_WITH_GROUPS('c.number'), [number], ctx)) || { number, name: 'Anonymous', tags: '[]' };
    return { contact, history: await lastMessages(number, ctx) };
};

/** Numbers stored more than once (none while customers.number is UNIQUE). */
const getDuplicates = async (ctx) => many(
    `SELECT number, COUNT(*) AS count, GROUP_CONCAT(id) AS ids, GROUP_CONCAT(name) AS names
     FROM customers
     GROUP BY number
     HAVING COUNT(*) > 1`,
    [],
    ctx,
);

/**
 * Deletes the duplicates and their memberships. Kept 1:1: the primary contact is not changed (nothing is
 * moved to it) and an empty duplicate list rejects (empty IN ()).
 */
const mergeContacts = async (primaryId, duplicateIds, ctx) => withTransaction(async (tx) => {
    const list = duplicateIds.map((_, i) => `$${i + 1}`).join(',');
    await query(`DELETE FROM contact_groups WHERE contact_id IN (${list})`, duplicateIds, tx);
    await query(`DELETE FROM customers WHERE id IN (${list})`, duplicateIds, tx);
    return { success: true };
}, ctx);

const INTELLIGENCE_COUNTERS = {
    hot_leads: "interest_score > 70 OR lifecycle_stage = 'opportunity'",
    churn_risks: 'sentiment_score < 40',
    premium_buyers: 'loyalty_score > 70 AND price_sensitivity_score < 30',
    bargainers: 'price_sensitivity_score > 70',
    info_seekers: 'interest_score > 60 AND (lifetime_value = 0 OR lifetime_value IS NULL)',
    total_intel_tracked: 'interest_score > 0 OR price_sensitivity_score > 0',
};

/** CRM intelligence counters for the AI control page (COUNT strings, as before). */
const getIntelligenceStats = async (ctx) => {
    const entries = await Promise.all(Object.entries(INTELLIGENCE_COUNTERS).map(async ([key, where]) => {
        const row = await one(`SELECT COUNT(*) AS count FROM customers WHERE ${where}`, [], ctx);
        return [key, row?.count || 0];
    }));
    return Object.fromEntries(entries);
};

module.exports = {
    addCustomer, getCustomers, updateCustomer, getCustomerByNumber, manageSavedAddress, updateCustomerTags,
    updateCustomerScore, deleteCustomer, bulkDeleteCustomers, syncCustomer, updateCustomerIntel,
    getCustomerAIStatus, updateCustomerAIStatusByNumber, updateCustomerMetrics,
    getContactStats, getContactHistory, getContactHistoryByPhone, getDuplicates, mergeContacts, getIntelligenceStats,
    addCustomerTags, normalizeTag, mergeTags,
};
