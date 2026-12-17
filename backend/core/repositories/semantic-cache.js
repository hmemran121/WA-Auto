'use strict';
/**
 * Semantic cache (B-4.3): saved AI answers by query hash (ai_response_cache), their curation (golden
 * answers, intent clusters), invalidation, analytics, and the catalog version hash the cache keys on.
 * Ported 1:1 from db.js (same names, same result shapes, same best-effort error handling; db.js re-exports).
 */
const crypto = require('crypto');
const { one, many, changes } = require('./base');

/** Best effort: `fallback` (or its result) when fn fails. */
const orElse = async (fn, fallback) => {
    try {
        return await fn();
    } catch {
        return typeof fallback === 'function' ? fallback() : fallback;
    }
};

/** One hash over the listed columns of every row; NULL and '' differ, so do values moved between columns. */
const tableState = (table, columns) => `(SELECT md5(string_agg(md5(ROW(${columns})::text), '' ORDER BY id)) FROM ${table})`;

const VERSION_SQL = `SELECT concat_ws('_',
    ${tableState('intelligent_product_catalog', `id, name, sku, price, regular_price, sale_price, stock_status, stock_quantity, variants,
        category_id, description, full_description, ai_summary, ai_attributes, aliases`)},
    ${tableState('product_categories', 'id, name, shipping_inside, shipping_outside, special_policy')},
    ${tableState('knowledge_documents', 'id, title, content, is_pinned, pinned_item_id, response_style, expiry_date, media_url, media_type, action_tag')},
    ${tableState('knowledge_pins', 'id, knowledge_id, item_id, item_type')},
    ${tableState('business_profiles', `id, company_name, about_text, contact_email, contact_phone, address, delivery_charge_inside,
        delivery_charge_outside, delivery_timeframe, payment_methods, social_links, return_policy, refund_policy, shipping_policy,
        exchange_policy, operating_hours, main_website_url`)}) AS state`;

/**
 * A hash of everything an AI answer is built from: products (prices, sizes, stock), category delivery charges,
 * knowledge and the business profile; 'v1_default' when it cannot be read. Answers saved under another hash are
 * not reused, and the product index is rebuilt when it changes (vector-service.js). It used to cover only stock
 * and the number of products, so a changed price was quoted wrong for up to an hour (fixed 2026-12-17).
 * Embeddings, use counters and updated_at are left out: they change without changing an answer.
 */
const getCatalogVersionHash = () => orElse(async () => {
    const row = await one(VERSION_SQL);
    if (!row) return 'v1_default';
    return crypto.createHash('md5').update(row.state).digest('hex');
}, 'v1_default');

/** The newest unexpired answer for this query hash; `undefined` (not null) on a miss, as before. */
const getCachedAIResponse = async (queryHash) => (await many(
    'SELECT * FROM ai_response_cache WHERE query_hash = $1 AND (expires_at IS NULL OR expires_at > $2) ORDER BY id DESC LIMIT 1',
    [queryHash, new Date().toISOString()],
))[0];

/** The newest unexpired answers; [] when they cannot be read. */
const getRecentCachedAIResponses = (limit = 100) => orElse(
    () => many('SELECT * FROM ai_response_cache WHERE (expires_at IS NULL OR expires_at > $1) ORDER BY id DESC LIMIT $2', [new Date().toISOString(), limit]),
    [],
);

/**
 * Saves (or replaces, by query hash) an answer. Resolves { id }. If the full insert fails (an older schema
 * without the intent / tenant / version columns), it saves the basic fields instead and resolves { id: 0 };
 * it never rejects.
 */
const saveCachedAIResponse = async (data) => {
    const metadata = data.metadata ? JSON.stringify(data.metadata) : null;
    try {
        const row = await one(
            `INSERT INTO ai_response_cache (query_hash, pure_query, product_id, response_text, vector, metadata, intent_key, tenant_id, catalog_version_hash, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
             ON CONFLICT (query_hash) DO UPDATE SET pure_query = EXCLUDED.pure_query, product_id = EXCLUDED.product_id, response_text = EXCLUDED.response_text,
                 vector = EXCLUDED.vector, metadata = EXCLUDED.metadata, intent_key = EXCLUDED.intent_key, tenant_id = EXCLUDED.tenant_id,
                 catalog_version_hash = EXCLUDED.catalog_version_hash, expires_at = EXCLUDED.expires_at
             RETURNING id`,
            [
                data.queryHash, data.pureQuery, data.productId || null, data.responseText, data.vector || null, metadata,
                data.intentKey || null, data.tenantId || 'default', data.catalogVersionHash || null, data.expiresAt || null,
            ],
        );
        return { id: row ? row.id : null };
    } catch {
        await orElse(() => changes(
            `INSERT INTO ai_response_cache (query_hash, pure_query, product_id, response_text, vector, metadata, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)
             ON CONFLICT (query_hash) DO UPDATE SET pure_query = EXCLUDED.pure_query, product_id = EXCLUDED.product_id, response_text = EXCLUDED.response_text,
                 vector = EXCLUDED.vector, metadata = EXCLUDED.metadata, expires_at = EXCLUDED.expires_at`,
            [data.queryHash, data.pureQuery, data.productId || null, data.responseText, data.vector || null, metadata, data.expiresAt || null],
        ), null);
        return { id: 0 };
    }
};

const invalidateProductCache = async (productId) => ({
    changes: await changes('DELETE FROM ai_response_cache WHERE product_id = $1', [productId]),
});

/**
 * Drops the tenant's answers (and those without a tenant), keeping golden ones. If that fails, the whole
 * cache is cleared instead and { changes: 0 } returned, as before.
 */
const invalidateTenantCache = (tenantId = 'default') => orElse(
    async () => ({
        changes: await changes('DELETE FROM ai_response_cache WHERE (is_golden IS NULL OR is_golden = 0) AND (tenant_id = $1 OR tenant_id IS NULL)', [tenantId]),
    }),
    async () => {
        await orElse(() => changes('DELETE FROM ai_response_cache'), null);
        return { changes: 0 };
    },
);

/** One more hit (a row without a count counts as 1). Errors are ignored; resolves undefined. */
const incrementCacheHit = async (id) => {
    await orElse(() => changes('UPDATE ai_response_cache SET hit_count = COALESCE(hit_count, 1) + 1 WHERE id = $1', [id]), null);
};

/** The tenant's answers grouped by intent (no intent → 'UNASSIGNED'), newest first; [] when unreadable. */
const getCacheClusters = (tenantId = 'default') => orElse(async () => {
    const rows = await many('SELECT * FROM ai_response_cache WHERE (tenant_id = $1 OR tenant_id IS NULL) ORDER BY id DESC', [tenantId]);
    const clusters = {};
    (rows || []).forEach((row) => {
        const ik = row.intent_key || 'UNASSIGNED';
        if (!clusters[ik]) clusters[ik] = { intent_key: ik, total_queries: 0, total_hits: 0, golden_count: 0, items: [] };
        clusters[ik].total_queries += 1;
        clusters[ik].total_hits += (row.hit_count || 1);
        if (row.is_golden) clusters[ik].golden_count += 1;
        clusters[ik].items.push(row);
    });
    return Object.values(clusters);
}, []);

/** Edits an answer: new text, golden or not, and optionally a new intent. */
const updateCacheResponse = async (id, responseText, isGolden = 0, intentKey = null) => {
    const sets = ['response_text = $1', 'is_golden = $2'];
    const params = [responseText, isGolden ? 1 : 0];
    if (intentKey) {
        params.push(intentKey);
        sets.push(`intent_key = $${params.length}`);
    }
    params.push(id);
    return { success: true, changes: await changes(`UPDATE ai_response_cache SET ${sets.join(', ')} WHERE id = $${params.length}`, params) };
};

const reassignCacheIntent = async (id, targetIntent) => ({
    success: true,
    changes: await changes('UPDATE ai_response_cache SET intent_key = $1 WHERE id = $2', [targetIntent, id]),
});

const deleteCacheItem = async (id) => ({
    success: true,
    changes: await changes('DELETE FROM ai_response_cache WHERE id = $1', [id]),
});

const EMPTY_ANALYTICS = { total_cached_entries: 0, total_hits: 0, golden_templates_count: 0, estimated_tokens_saved: 0, estimated_cost_saved: 0 };

/** Entries, hits, golden answers and the estimated tokens / cost saved (~1,800 tokens a hit, $0.35 per 1M). */
const getCacheAnalytics = (tenantId = 'default') => orElse(async () => {
    const row = await one(
        `SELECT COUNT(*) AS total_cached_entries,
                SUM(COALESCE(hit_count, 1)) AS total_hits,
                SUM(CASE WHEN is_golden = 1 THEN 1 ELSE 0 END) AS golden_templates_count
           FROM ai_response_cache
          WHERE (tenant_id = $1 OR tenant_id IS NULL)`,
        [tenantId],
    );
    if (!row) return { ...EMPTY_ANALYTICS };
    const totalHits = row.total_hits || 0;
    const estimatedTokensSaved = totalHits * 1800;
    const estimatedCostSaved = (estimatedTokensSaved / 1000000) * 0.35;
    return {
        total_cached_entries: row.total_cached_entries || 0,
        total_hits: totalHits,
        golden_templates_count: row.golden_templates_count || 0,
        estimated_tokens_saved: estimatedTokensSaved,
        estimated_cost_saved: parseFloat(estimatedCostSaved.toFixed(4)),
    };
}, () => ({ ...EMPTY_ANALYTICS }));

module.exports = {
    getCatalogVersionHash,
    getCachedAIResponse,
    getRecentCachedAIResponses,
    saveCachedAIResponse,
    invalidateProductCache,
    invalidateTenantCache,
    incrementCacheHit,
    getCacheClusters,
    updateCacheResponse,
    reassignCacheIntent,
    deleteCacheItem,
    getCacheAnalytics,
};
