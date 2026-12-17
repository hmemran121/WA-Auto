'use strict';
/**
 * AI brain knowledge base (B-4.3): the business profile, the AI product catalog, knowledge documents and
 * their pins, product categories, the crawler frontier and the intent media library. Ported 1:1 from db.js
 * (same names, same result shapes; db.js re-exports). The semantic cache is ported separately.
 */
const crypto = require('crypto');
const { query, one, many, changes, withTransaction } = require('./base');

/** Adds `col = $n` for each defined key (in the given order). */
const setList = (data, cols, sets, params) => {
    for (const col of cols) {
        if (data[col] !== undefined) {
            params.push(data[col]);
            sets.push(`${col} = $${params.length}`);
        }
    }
};

// ── Business profile (one row) ──────────────────────────────────────────────

const PROFILE_COLUMNS = [
    'company_name', 'about_text', 'contact_email', 'contact_phone', 'address', 'delivery_charge_inside', 'delivery_charge_outside',
    'delivery_timeframe', 'payment_methods', 'social_links', 'return_policy', 'refund_policy', 'shipping_policy', 'exchange_policy',
    'operating_hours', 'main_website_url', 'ai_auto_reply_enabled', 'embedding',
];

/** The profile, or {} when none is saved yet. */
const getBusinessProfile = async () => (await one('SELECT * FROM business_profiles ORDER BY id DESC LIMIT 1')) || {};

/** Updates the given fields of the profile, or creates it the first time. Resolves { success, id }. */
const saveBusinessProfile = async (data) => {
    const row = await one('SELECT id FROM business_profiles LIMIT 1');
    if (row) {
        const sets = []; const params = [];
        setList(data, PROFILE_COLUMNS, sets, params);
        if (sets.length === 0) return { success: true, id: row.id };
        params.push(row.id);
        await changes(`UPDATE business_profiles SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length}`, params);
        return { success: true, id: row.id };
    }
    const created = await one(
        `INSERT INTO business_profiles (${PROFILE_COLUMNS.join(', ')})
         VALUES (${PROFILE_COLUMNS.map((_, i) => `$${i + 1}`).join(', ')})
         RETURNING id`,
        PROFILE_COLUMNS.map((c) => data[c]),
    );
    return { success: true, id: created.id };
};

// ── AI product catalog ──────────────────────────────────────────────────────

/** Variants are always an object: an array becomes { items }, anything unreadable { items: [] }. */
const normaliseVariants = (value) => {
    try {
        const raw = value ? (typeof value === 'string' ? JSON.parse(value) : value) : null;
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw;
        return Array.isArray(raw) ? { items: raw } : { items: [] };
    } catch {
        return { items: [] };
    }
};

/** Products with their category (name, shipping, policy), newest change first. Filters: url, search, category. */
const getAIProducts = async (options = {}) => {
    const { search, url, category_id, limit = 10000, offset = 0 } = options;
    const conditions = []; const params = [];
    if (url) {
        params.push(url);
        conditions.push(`product_url = $${params.length}`);
    }
    if (search) {
        params.push(`%${search}%`, `%${search}%`);
        conditions.push(`(ipc.name LIKE $${params.length - 1} OR ipc.description LIKE $${params.length})`);
    }
    if (category_id) {
        params.push(category_id);
        conditions.push(`ipc.category_id = $${params.length}`);
    }
    params.push(limit, offset);
    const rows = await many(
        `SELECT ipc.*, pc.name AS category_name, pc.shipping_inside, pc.shipping_outside, pc.special_policy
           FROM intelligent_product_catalog ipc
           LEFT JOIN product_categories pc ON ipc.category_id = pc.id
          ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
          ORDER BY ipc.updated_at DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
    );
    return rows.map((r) => ({ ...r, variants: normaliseVariants(r.variants) }));
};

/** One product with its category name; `undefined` (not null) when there is none, as before. */
const getAIProductById = async (id) => {
    const [row] = await many(
        `SELECT ipc.*, pc.name AS category_name
           FROM intelligent_product_catalog ipc
           LEFT JOIN product_categories pc ON ipc.category_id = pc.id
          WHERE ipc.id = $1`,
        [id],
    );
    if (row) row.variants = normaliseVariants(row.variants);
    return row;
};

/** Number of products (a string, as PostgreSQL returns it), optionally matching a search. */
const countAIProducts = async (options = {}) => {
    const { search } = options;
    const row = search
        ? await one('SELECT COUNT(*) AS count FROM intelligent_product_catalog WHERE name LIKE $1 OR description LIKE $2', [`%${search}%`, `%${search}%`])
        : await one('SELECT COUNT(*) AS count FROM intelligent_product_catalog');
    return row?.count || 0;
};

/** Products still waiting for their embedding. */
const countAIProductsPendingVector = async () => {
    const row = await one(
        `SELECT COUNT(*) AS count
           FROM intelligent_product_catalog
          WHERE embedding IS NULL OR embedding = 'null' OR embedding = '[]' OR embedding = ''`,
    );
    return row?.count || 0;
};

/** Products on back-order: stock below zero (a number). */
const countBackOrders = async () =>
    (await one('SELECT COUNT(*)::int AS count FROM intelligent_product_catalog WHERE stock_quantity < 0')).count;

/**
 * A new product. Resolves { id }. technical_attributes (or specifications) is plain text such as
 * "Fit: Slim | Stretch: Low"; none gives '' (TEXT since migration 1766361600000).
 */
const addAIProduct = async (data) => {
    const {
        name, sku, price, description, full_description, image_url, product_url, variants, source = 'manual', manual_override = 1,
        vector_id, embedding, regular_price, sale_price, category_id,
    } = data;
    const variantsStr = variants ? (typeof variants === 'string' ? variants : JSON.stringify(variants)) : '{}';
    const row = await one(
        `INSERT INTO intelligent_product_catalog (
             name, sku, price, description, full_description, image_url, product_url, variants, source, manual_override, vector_id,
             embedding, regular_price, sale_price, technical_attributes, category_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
         RETURNING id`,
        [
            name, sku, price, description, full_description, image_url, product_url, variantsStr,
            source, manual_override, vector_id, embedding, regular_price, sale_price,
            data.technical_attributes || data.specifications || '',
            category_id,
        ],
    );
    return { id: row.id };
};

const PRODUCT_COLUMNS = [
    'name', 'sku', 'price', 'description', 'full_description', 'image_url', 'product_url', 'category_id', 'manual_override',
    'vector_id', 'embedding', 'regular_price', 'sale_price',
];

/** Updates the given fields. New variants also set stock_quantity to the sum of the variants' stock. */
const updateAIProduct = async (id, data) => {
    const { variants, stock_quantity, ai_attributes, ai_summary } = data;
    const sets = []; const params = [];
    const add = (col, v) => { params.push(v); sets.push(`${col} = $${params.length}`); };

    setList(data, PRODUCT_COLUMNS, sets, params);
    if (ai_attributes !== undefined) add('ai_attributes', typeof ai_attributes === 'string' ? ai_attributes : JSON.stringify(ai_attributes));
    if (ai_summary !== undefined) add('ai_summary', ai_summary);

    // Stock sync: when variants are given, stock_quantity is recalculated from them
    if (variants !== undefined) {
        add('variants', typeof variants === 'string' ? variants : JSON.stringify(variants));
        try {
            const parsed = typeof variants === 'string' ? JSON.parse(variants) : variants;
            const items = parsed?.items || (Array.isArray(parsed) ? parsed : []);
            add('stock_quantity', items.reduce((sum, v) => sum + (parseFloat(v.stock || v.stock_quantity || v.quantity) || 0), 0));
        } catch (e) {
            console.error('Stock recalibration error in updateAIProduct:', e);
            if (stock_quantity !== undefined) add('stock_quantity', stock_quantity);
        }
    } else if (stock_quantity !== undefined) {
        add('stock_quantity', stock_quantity);
    }
    if (data.technical_attributes !== undefined || data.specifications !== undefined) add('technical_attributes', data.technical_attributes || data.specifications);

    if (sets.length === 0) return { success: true };
    params.push(id);
    await changes(`UPDATE intelligent_product_catalog SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length}`, params);
    return { success: true };
};

const deleteAIProduct = async (id) => ({
    success: true,
    changes: await changes('DELETE FROM intelligent_product_catalog WHERE id = $1', [id]),
});

const bulkDeleteAIProducts = async (ids) => {
    if (!ids || ids.length === 0) return { success: true, changes: 0 };
    return {
        success: true,
        changes: await changes(`DELETE FROM intelligent_product_catalog WHERE id IN (${ids.map((_, i) => `$${i + 1}`).join(',')})`, ids),
    };
};

/** Deletes the products matching a search, or every product when no search is given. */
const bulkDeleteAIProductsByFilter = async (filter = {}) => {
    const { search } = filter;
    const n = search
        ? await changes('DELETE FROM intelligent_product_catalog WHERE name LIKE $1 OR description LIKE $2', [`%${search}%`, `%${search}%`])
        : await changes('DELETE FROM intelligent_product_catalog');
    return { success: true, changes: n };
};

// ── Knowledge documents and pins ────────────────────────────────────────────

/** Documents (newest first) with their pinned items; if the pins cannot be read, every list is empty. */
const getKnowledgeDocuments = async (options = {}) => {
    const { onlyUnvectorized = false } = options;
    const docs = await many(`SELECT * FROM knowledge_documents${onlyUnvectorized ? ' WHERE embedding IS NULL' : ''} ORDER BY created_at DESC`);
    if (!docs || docs.length === 0) return [];
    let pins;
    try {
        pins = await many('SELECT * FROM knowledge_pins');
    } catch (err) {
        console.error('[DB] Error fetching pins:', err);
        return docs.map((d) => ({ ...d, pinned_items: [] }));
    }
    return docs.map((doc) => ({
        ...doc,
        pinned_items: pins.filter((p) => p.knowledge_id === doc.id).map((p) => ({ id: p.item_id, type: p.item_type })),
    }));
};

const KNOWLEDGE_COLUMNS = [
    'title', 'content', 'type', 'embedding', 'is_pinned', 'pinned_item_id', 'expiry_date', 'media_url', 'media_type', 'action_tag', 'response_style',
];

const updateKnowledgeDocument = async (id, data) => {
    const sets = []; const params = [];
    setList(data, KNOWLEDGE_COLUMNS, sets, params);
    if (sets.length === 0) return { success: true };
    params.push(id);
    await changes(`UPDATE knowledge_documents SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return { success: true };
};

const addKnowledgeDocument = async (data) => {
    const {
        title, content, type = 'faq', embedding = null, is_pinned = 0, pinned_item_id = null, response_style = 'conversational',
        expiry_date = null, media_url = null, media_type = null, action_tag = null,
    } = data;
    const row = await one(
        `INSERT INTO knowledge_documents (title, content, type, embedding, is_pinned, pinned_item_id, response_style, expiry_date, media_url, media_type, action_tag)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
         RETURNING id`,
        [title, content, type, embedding, is_pinned, pinned_item_id, response_style, expiry_date, media_url, media_type, action_tag],
    );
    return { id: row.id };
};

const incrementKnowledgeUsage = async (id) => {
    await changes('UPDATE knowledge_documents SET usage_count = usage_count + 1, last_used_at = CURRENT_TIMESTAMP WHERE id = $1', [id]);
    return true;
};

/** Replaces a document's pins ([{ id, type }]) in one transaction. */
const syncKnowledgePins = async (docId, pins) => {
    const rows = [];
    pins.forEach((p) => rows.push([docId, p.id, p.type]));
    await withTransaction(async (ctx) => {
        await changes('DELETE FROM knowledge_pins WHERE knowledge_id = $1', [docId], ctx);
        for (const r of rows) await changes('INSERT INTO knowledge_pins (knowledge_id, item_id, item_type) VALUES ($1, $2, $3)', r, ctx);
    });
    return { success: true };
};

/** Documents pinned to this product or to its category (each row has the pin's item_type). */
const getPinsForProduct = (productId, categoryId) => many(
    `SELECT k.*, p.item_type
       FROM knowledge_documents k
       JOIN knowledge_pins p ON k.id = p.knowledge_id
      WHERE (p.item_type = 'product' AND p.item_id = $1)
         OR (p.item_type = 'category' AND p.item_id = $2)`,
    [productId, categoryId || null],
);

const deleteKnowledgeDocument = async (id) => ({
    success: true,
    changes: await changes('DELETE FROM knowledge_documents WHERE id = $1', [id]),
});

// ── Product categories ──────────────────────────────────────────────────────

const getCategories = () => many('SELECT * FROM product_categories ORDER BY name ASC');

const addCategory = async (data) => {
    const { name, shipping_inside, shipping_outside, special_policy } = data;
    const row = await one(
        'INSERT INTO product_categories (name, shipping_inside, shipping_outside, special_policy) VALUES ($1, $2, $3, $4) RETURNING id',
        [name, shipping_inside, shipping_outside, special_policy],
    );
    return { id: row.id };
};

const updateCategory = async (id, data) => {
    const sets = []; const params = [];
    setList(data, ['name', 'shipping_inside', 'shipping_outside', 'special_policy'], sets, params);
    if (sets.length === 0) return { success: true };
    params.push(id);
    await changes(`UPDATE product_categories SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
    return { success: true };
};

/** Deletes a category; its products keep going without one. One transaction. */
const deleteCategory = (id) => withTransaction(async (ctx) => {
    await changes('UPDATE intelligent_product_catalog SET category_id = NULL WHERE category_id = $1', [id], ctx);
    await changes('DELETE FROM product_categories WHERE id = $1', [id], ctx);
    return { success: true };
});

// ── Crawler frontier ────────────────────────────────────────────────────────

const urlHashOf = (url) => crypto.createHash('md5').update(url).digest('hex');

/**
 * One row per (process, URL): migration 1765670400000_crawler_frontier_unique adds the unique index.
 * Before it runs (no matching constraint, 42P10) the row is simply inserted, as it used to be.
 */
const addToFrontier = async (processId, url, status = 'pending') => {
    const urlHash = urlHashOf(url);
    let res;
    try {
        res = await query(
            `INSERT INTO crawler_frontier (process_id, url_hash, url, status) VALUES ($1, $2, $3, $4)
             ON CONFLICT (process_id, url_hash) DO UPDATE SET status = EXCLUDED.status, url = EXCLUDED.url
             RETURNING id`,
            [processId, urlHash, url, status],
        );
    } catch (e) {
        if (!(e && e.code === '42P10')) throw e;
        res = await query('INSERT INTO crawler_frontier (process_id, url_hash, url, status) VALUES ($1, $2, $3, $4) RETURNING id', [processId, urlHash, url, status]);
    }
    return { id: res.rows[0].id };
};

/** The URL's status for this process, or null. */
const checkFrontier = async (processId, url) => {
    const row = await one('SELECT status FROM crawler_frontier WHERE process_id = $1 AND url_hash = $2', [processId, urlHashOf(url)]);
    return row ? row.status : null;
};

const clearFrontier = async (processId) => ({
    changes: await changes('DELETE FROM crawler_frontier WHERE process_id = $1', [processId]),
});

// ── Intents (media library) ─────────────────────────────────────────────────

const getIntents = () => many('SELECT * FROM intelligent_intents ORDER BY intent_tag ASC');

const addIntent = async (data) => {
    const row = await one(
        'INSERT INTO intelligent_intents (intent_tag, media_url, media_type, description) VALUES ($1, $2, $3, $4) RETURNING id',
        [data.intent_tag.toUpperCase(), data.media_url, data.media_type || 'image', data.description],
    );
    return { id: row.id };
};

const deleteIntent = async (id) => {
    await changes('DELETE FROM intelligent_intents WHERE id = $1', [id]);
    return true;
};

module.exports = {
    getBusinessProfile,
    saveBusinessProfile,
    getAIProducts,
    getAIProductById,
    countAIProducts,
    countAIProductsPendingVector,
    countBackOrders,
    addAIProduct,
    updateAIProduct,
    deleteAIProduct,
    bulkDeleteAIProducts,
    bulkDeleteAIProductsByFilter,
    getKnowledgeDocuments,
    updateKnowledgeDocument,
    addKnowledgeDocument,
    incrementKnowledgeUsage,
    syncKnowledgePins,
    getPinsForProduct,
    deleteKnowledgeDocument,
    getCategories,
    addCategory,
    updateCategory,
    deleteCategory,
    addToFrontier,
    checkFrontier,
    clearFrontier,
    getIntents,
    addIntent,
    deleteIntent,
};
