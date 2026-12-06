/**
 * core/repositories/analytics.js best-effort paths (B-4.3): what the adapter versions did when a query
 * failed or found nothing. Totals fall back to 0, report parts to their empty value; a failed list query
 * still rejects. The database layer is mocked.
 */
'use strict';

const load = (one, many) => {
    let repo;
    jest.isolateModules(() => {
        jest.doMock('../../core/repositories/base', () => ({ one, many }));
        repo = require('../../core/repositories/analytics');
    });
    return repo;
};

afterEach(() => jest.dontMock('../../core/repositories/base'));

describe('analytics repository fallbacks', () => {
    test('getAIAnalytics: every failed part gives its empty value, keys in the same order', async () => {
        const fail = jest.fn().mockRejectedValue(new Error('down'));
        const repo = load(fail, fail);
        const out = await repo.getAIAnalytics();
        expect(out).toEqual({ total_replies: 0, handovers: 0, avg_confidence: 0, daily_trends: [], top_knowledge: [] });
        expect(Object.keys(out)).toEqual(['total_replies', 'handovers', 'avg_confidence', 'daily_trends', 'top_knowledge']);
    });

    test('getAIAnalytics: no row / null values give 0', async () => {
        const repo = load(jest.fn().mockResolvedValue(null), jest.fn().mockResolvedValue([]));
        expect(await repo.getAIAnalytics()).toEqual({ total_replies: 0, handovers: 0, avg_confidence: 0, daily_trends: [], top_knowledge: [] });
        const repo2 = load(jest.fn().mockResolvedValue({ count: null, avg: null }), jest.fn().mockResolvedValue([]));
        expect(await repo2.getAIAnalytics()).toMatchObject({ total_replies: 0, handovers: 0, avg_confidence: 0 });
    });

    test('getAILogs / getAIConfigLogs: a failed or empty count gives total 0; a failed list rejects', async () => {
        const rows = [{ id: 1 }];
        const many = jest.fn().mockResolvedValue(rows);
        expect(await load(jest.fn().mockRejectedValue(new Error('x')), many).getAILogs()).toEqual({ logs: rows, total: 0 });
        expect(await load(jest.fn().mockResolvedValue(null), many).getAIConfigLogs(5)).toEqual({ logs: rows, total: 0 });
        expect(many).toHaveBeenLastCalledWith(expect.any(String), [5, 50, 0]);
        await expect(load(jest.fn(), jest.fn().mockRejectedValue(new Error('list'))).getAILogs()).rejects.toThrow('list');
    });

    test('getDailySentCount: no row gives 0; getAIUsageStats defaults to 7 days', async () => {
        expect(await load(jest.fn().mockResolvedValue(null), jest.fn()).getDailySentCount()).toBe(0);
        const many = jest.fn().mockResolvedValue([]);
        await load(jest.fn(), many).getAIUsageStats();
        expect(many).toHaveBeenCalledWith(expect.any(String), ['-7 days']);
    });
});
