/**
 * B-4.3 semantic cache (tests first): the AI response cache of db.js (lookup, save, invalidation, clusters,
 * curation, analytics) and the catalog version hash, written against the adapter versions and kept green
 * after the port to core/repositories/semantic-cache.js. Result shapes are pinned exactly (a miss is
 * `undefined`; analytics counts come back as strings). Rows use their own tenant; table-wide numbers are
 * checked as differences.
 */
'use strict';

const crypto = require('crypto');
const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const T = 'b43cache_t';
const H = (s) => `b43cache_${s}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;

const cleanup = async () => {
    await testQuery('DELETE FROM ai_response_cache WHERE query_hash LIKE $1 OR tenant_id = $2', ['b43cache_%', T]);
    await testQuery("DELETE FROM intelligent_product_catalog WHERE name = 'b43cache_prod'");
};
beforeAll(cleanup);
afterAll(cleanup);

const save = (key, over = {}) => db.saveCachedAIResponse({ queryHash: H(key), pureQuery: `q ${key}`, responseText: `r ${key}`, tenantId: T, ...over });

describe('save and look up', () => {
    test('save inserts, then updates the same query hash; lookup skips expired rows; a miss is undefined', async () => {
        const first = await save('a', { productId: 5, vector: '[0.1]', metadata: { m: 1 }, intentKey: 'PRICE', catalogVersionHash: 'v1' });
        expect(Object.keys(first)).toEqual(['id']);
        expect(typeof first.id).toBe('number');
        const again = await save('a', { responseText: 'r a2' });
        expect(again.id).toBe(first.id);
        const row = await db.getCachedAIResponse(H('a'));
        expect(row).toMatchObject({
            id: first.id, query_hash: H('a'), pure_query: 'q a', response_text: 'r a2', product_id: null, vector: null,
            metadata: null, intent_key: null, tenant_id: T, catalog_version_hash: null, is_golden: 0, hit_count: 1, expires_at: null,
        });
        expect(row.timestamp).toBeInstanceOf(Date);

        await save('old', { expiresAt: new Date(Date.now() - 60000).toISOString() });
        expect(await db.getCachedAIResponse(H('old'))).toBeUndefined();
        await save('fresh', { expiresAt: new Date(Date.now() + 60000).toISOString(), metadata: { x: [1] } });
        expect(await db.getCachedAIResponse(H('fresh'))).toMatchObject({ metadata: { x: [1] } });
        expect(await db.getCachedAIResponse(H('none'))).toBeUndefined();

        // no tenant → 'default'
        await db.saveCachedAIResponse({ queryHash: H('deftenant'), pureQuery: 'q', responseText: 'r' });
        expect((await db.getCachedAIResponse(H('deftenant'))).tenant_id).toBe('default');
        await testQuery('DELETE FROM ai_response_cache WHERE query_hash = $1', [H('deftenant')]);
    });

    test('recent: unexpired, newest first, limited', async () => {
        await save('r1');
        await save('r2');
        const recent = await db.getRecentCachedAIResponses(500);
        const mine = recent.filter((r) => r.tenant_id === T).map((r) => r.query_hash);
        expect(mine.indexOf(H('r2'))).toBeLessThan(mine.indexOf(H('r1')));
        expect(mine).not.toContain(H('old'));
        expect(await db.getRecentCachedAIResponses(1)).toHaveLength(1);
    });

    test('hit counter starts at 1 and adds one; resolves undefined', async () => {
        const { id } = await save('hit');
        expect(await db.incrementCacheHit(id)).toBeUndefined();
        await db.incrementCacheHit(id);
        expect((await db.getCachedAIResponse(H('hit'))).hit_count).toBe(3);
        expect(await db.incrementCacheHit(999999999)).toBeUndefined();
    });
});

describe('curation, clusters and analytics', () => {
    test('clusters by intent (unassigned too), golden edit, reassign, delete, analytics', async () => {
        await cleanup();
        const before = await db.getCacheAnalytics(T);
        const { id: a } = await save('c1', { intentKey: 'PRICE' });
        const { id: b } = await save('c2', { intentKey: 'PRICE' });
        const { id: c } = await save('c3');
        await db.incrementCacheHit(a);

        expect(await db.updateCacheResponse(b, 'golden answer', 1)).toEqual({ success: true, changes: 1 });
        expect(await db.updateCacheResponse(c, 'moved', 0, 'DELIVERY')).toEqual({ success: true, changes: 1 });
        expect(await db.updateCacheResponse(999999999, 'x')).toEqual({ success: true, changes: 0 });
        expect((await db.getCachedAIResponse(H('c2')))).toMatchObject({ response_text: 'golden answer', is_golden: 1, intent_key: 'PRICE' });

        const clusters = (await db.getCacheClusters(T)).filter((k) => ['PRICE', 'DELIVERY'].includes(k.intent_key));
        const price = clusters.find((k) => k.intent_key === 'PRICE');
        expect(Object.keys(price)).toEqual(['intent_key', 'total_queries', 'total_hits', 'golden_count', 'items']);
        expect(price).toMatchObject({ total_queries: 2, total_hits: 3, golden_count: 1 });
        expect(price.items.map((i) => i.id)).toEqual([b, a]);

        expect(await db.reassignCacheIntent(a, 'DELIVERY')).toEqual({ success: true, changes: 1 });
        const delivery = (await db.getCacheClusters(T)).find((k) => k.intent_key === 'DELIVERY');
        expect(delivery.items.map((i) => i.id)).toEqual([c, a]);

        const { id: u } = await save('c4');
        expect((await db.getCacheClusters(T)).find((k) => k.intent_key === 'UNASSIGNED').items.map((i) => i.id)).toContain(u);

        const after = await db.getCacheAnalytics(T);
        expect(Object.keys(after)).toEqual(['total_cached_entries', 'total_hits', 'golden_templates_count', 'estimated_tokens_saved', 'estimated_cost_saved']);
        expect(typeof after.total_cached_entries).toBe('string');
        expect(typeof after.total_hits).toBe('string');
        expect(typeof after.golden_templates_count).toBe('string');
        expect(Number(after.total_cached_entries) - Number(before.total_cached_entries)).toBe(4);
        expect(Number(after.total_hits) - Number(before.total_hits)).toBe(5);
        expect(Number(after.golden_templates_count) - Number(before.golden_templates_count)).toBe(1);
        expect(after.estimated_tokens_saved).toBe(Number(after.total_hits) * 1800);
        expect(after.estimated_cost_saved).toBe(parseFloat(((Number(after.total_hits) * 1800 / 1000000) * 0.35).toFixed(4)));

        expect(await db.deleteCacheItem(u)).toEqual({ success: true, changes: 1 });
        expect(await db.deleteCacheItem(u)).toEqual({ success: true, changes: 0 });
    });

    test('analytics for an empty tenant: zero counts as strings / numbers as before', async () => {
        const out = await db.getCacheAnalytics('b43cache_empty_tenant');
        // rows with tenant_id NULL count for every tenant: only the shape is pinned here
        expect(Object.keys(out)).toEqual(['total_cached_entries', 'total_hits', 'golden_templates_count', 'estimated_tokens_saved', 'estimated_cost_saved']);
        expect(typeof out.estimated_tokens_saved).toBe('number');
        expect(typeof out.estimated_cost_saved).toBe('number');
    });
});

describe('invalidation', () => {
    test('per product; per tenant keeps golden rows', async () => {
        await cleanup();
        await save('p1', { productId: 777001 });
        await save('p2', { productId: 777001 });
        await save('p3', { productId: 777002 });
        expect(await db.invalidateProductCache(777001)).toEqual({ changes: 2 });
        expect(await db.invalidateProductCache(777001)).toEqual({ changes: 0 });

        const { id: g } = await save('g');
        await db.updateCacheResponse(g, 'keep', 1);
        const res = await db.invalidateTenantCache(T);
        expect(Object.keys(res)).toEqual(['changes']);
        expect(res.changes).toBeGreaterThanOrEqual(1);
        const left = await q('SELECT query_hash FROM ai_response_cache WHERE tenant_id = $1', [T]);
        expect(left.map((r) => r.query_hash)).toEqual([H('g')]);
    });
});

describe('getCatalogVersionHash', () => {
    test('md5 of newest id, count and total stock; changes when a product is added and when stock changes', async () => {
        const [s] = await q('SELECT MAX(id) AS m, COUNT(*) AS c, SUM(stock_quantity) AS t FROM intelligent_product_catalog');
        const h1 = await db.getCatalogVersionHash();
        expect(h1).toBe(crypto.createHash('md5').update(`${s.m || 0}_${s.c || 0}_${s.t || 0}`).digest('hex'));
        await q("INSERT INTO intelligent_product_catalog (name, stock_quantity) VALUES ('b43cache_prod', 3)");
        const h2 = await db.getCatalogVersionHash();
        expect(h2).not.toBe(h1);
        await q("UPDATE intelligent_product_catalog SET stock_quantity = 30 WHERE name = 'b43cache_prod'");
        const h3 = await db.getCatalogVersionHash();
        expect(h3).not.toBe(h2);
        // same state → same hash
        expect(await db.getCatalogVersionHash()).toBe(h3);
    });

    test('a product deleted and another added (same count) still changes the hash', async () => {
        const h1 = await db.getCatalogVersionHash();
        await q("DELETE FROM intelligent_product_catalog WHERE name = 'b43cache_prod'");
        await q("INSERT INTO intelligent_product_catalog (name, stock_quantity) VALUES ('b43cache_prod', 30)");
        expect(await db.getCatalogVersionHash()).not.toBe(h1);
    });
});
