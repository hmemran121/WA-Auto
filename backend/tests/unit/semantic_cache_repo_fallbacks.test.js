/**
 * core/repositories/semantic-cache.js best-effort paths (B-4.3): what the adapter versions did when a query
 * failed. The database layer is mocked.
 */
'use strict';

const load = (base) => {
    let repo;
    jest.isolateModules(() => {
        jest.doMock('../../core/repositories/base', () => base);
        repo = require('../../core/repositories/semantic-cache');
    });
    return repo;
};
const down = () => jest.fn().mockRejectedValue(new Error('down'));

afterEach(() => jest.dontMock('../../core/repositories/base'));

describe('semantic cache fallbacks', () => {
    test('version hash: failure or no row → v1_default', async () => {
        expect(await load({ one: down(), many: down(), changes: down() }).getCatalogVersionHash()).toBe('v1_default');
        expect(await load({ one: jest.fn().mockResolvedValue(null), many: down(), changes: down() }).getCatalogVersionHash()).toBe('v1_default');
    });

    test('reads that fail give [] / zero analytics; lookup and edits still reject', async () => {
        const repo = load({ one: down(), many: down(), changes: down() });
        expect(await repo.getRecentCachedAIResponses()).toEqual([]);
        expect(await repo.getCacheClusters()).toEqual([]);
        const zero = { total_cached_entries: 0, total_hits: 0, golden_templates_count: 0, estimated_tokens_saved: 0, estimated_cost_saved: 0 };
        expect(await repo.getCacheAnalytics()).toEqual(zero);
        expect(await load({ one: jest.fn().mockResolvedValue(null), many: down(), changes: down() }).getCacheAnalytics()).toEqual(zero);
        expect(await repo.incrementCacheHit(1)).toBeUndefined();
        await expect(repo.getCachedAIResponse('h')).rejects.toThrow('down');
        await expect(repo.invalidateProductCache(1)).rejects.toThrow('down');
        await expect(repo.updateCacheResponse(1, 't')).rejects.toThrow('down');
        await expect(repo.reassignCacheIntent(1, 'X')).rejects.toThrow('down');
        await expect(repo.deleteCacheItem(1)).rejects.toThrow('down');
    });

    test('analytics with null sums: zeros', async () => {
        const repo = load({ one: jest.fn().mockResolvedValue({ total_cached_entries: null, total_hits: null, golden_templates_count: null }), many: down(), changes: down() });
        expect(await repo.getCacheAnalytics('t')).toEqual({ total_cached_entries: 0, total_hits: 0, golden_templates_count: 0, estimated_tokens_saved: 0, estimated_cost_saved: 0 });
    });

    test('save: full insert fails → legacy insert, { id: 0 }, never rejects; no returned row → id null', async () => {
        const changes = jest.fn().mockResolvedValue(1);
        const repo = load({ one: down(), many: down(), changes });
        expect(await repo.saveCachedAIResponse({ queryHash: 'h', pureQuery: 'q', responseText: 'r', metadata: { a: 1 } })).toEqual({ id: 0 });
        expect(changes.mock.calls[0][0]).not.toMatch(/intent_key/);
        expect(changes.mock.calls[0][1]).toEqual(['h', 'q', null, 'r', null, '{"a":1}', null]);
        expect(await load({ one: down(), many: down(), changes: down() }).saveCachedAIResponse({ queryHash: 'h' })).toEqual({ id: 0 });
        expect(await load({ one: jest.fn().mockResolvedValue(null), many: down(), changes }).saveCachedAIResponse({ queryHash: 'h' })).toEqual({ id: null });
    });

    test('tenant invalidation: failure clears the whole cache and gives { changes: 0 }', async () => {
        const changes = jest.fn().mockRejectedValueOnce(new Error('down')).mockResolvedValueOnce(9);
        expect(await load({ one: down(), many: down(), changes }).invalidateTenantCache()).toEqual({ changes: 0 });
        expect(changes.mock.calls[0][1]).toEqual(['default']);
        expect(changes.mock.calls[1][0]).toBe('DELETE FROM ai_response_cache');
        expect(await load({ one: down(), many: down(), changes: down() }).invalidateTenantCache('t')).toEqual({ changes: 0 });
    });

    test('clusters: a row without a hit count counts as 1', async () => {
        const repo = load({ one: down(), many: jest.fn().mockResolvedValue([{ id: 2, intent_key: null, hit_count: null, is_golden: 0 }]), changes: down() });
        expect(await repo.getCacheClusters()).toEqual([{ intent_key: 'UNASSIGNED', total_queries: 1, total_hits: 1, golden_count: 0, items: [{ id: 2, intent_key: null, hit_count: null, is_golden: 0 }] }]);
    });
});
