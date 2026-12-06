/**
 * B-4.3 analytics domain (tests first): the AI-log analytics and the daily campaign-send count of db.js,
 * written against the adapter versions and kept green after the port to core/repositories/analytics.js.
 * Exact result shapes are pinned, including what PostgreSQL returns today (COUNT/SUM of integers as
 * strings, AVG / numeric as numbers, DATE() as a JS Date). Table-wide numbers are checked as differences,
 * so other rows in the test database do not matter.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const TAG = 'b43analytics';
const INTENT = 'B43_ANALYTICS_INTENT';
const N = '8801788000901';
const ids = {};
const q = async (sql, params) => (await testQuery(sql, params)).rows;

const cleanup = async () => {
    await testQuery('DELETE FROM ai_logs WHERE customer_number = $1', [N]);
    await testQuery('DELETE FROM ai_api_configs WHERE name = $1', [TAG]);
    await testQuery('DELETE FROM messages WHERE number = $1', [N]);
    await testQuery('DELETE FROM campaigns WHERE name = $1', [TAG]);
    await testQuery('DELETE FROM knowledge_documents WHERE title = $1', [TAG]);
};

const addLog = (fields) => {
    const row = { customer_number: N, detected_intent: INTENT, total_tokens: 10, tokens_saved: 0, cost: 0, is_handover: 0, confidence_score: 0, ...fields };
    const cols = Object.keys(row);
    return q(`INSERT INTO ai_logs (${cols.join(', ')}) VALUES (${cols.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING id`, Object.values(row));
};

beforeAll(async () => {
    await cleanup();
    [ids.cfg] = (await q(`INSERT INTO ai_api_configs (name, provider, api_key, model) VALUES ($1, 'google', 'k', 'm-test') RETURNING id`, [TAG])).map((r) => r.id);
    [ids.campaign] = (await q(`INSERT INTO campaigns (name, message, status, target_type, target_id) VALUES ($1, 'x', 'completed', 'group', '0') RETURNING id`, [TAG])).map((r) => r.id);
});
afterAll(cleanup);

describe('getAIIntentAnalytics', () => {
    test('one row per intent: count and token sums as strings, average as a number', async () => {
        await addLog({ total_tokens: 10, tokens_saved: 4 });
        await addLog({ total_tokens: 30, tokens_saved: 6 });
        const row = (await db.getAIIntentAnalytics()).find((r) => r.detected_intent === INTENT);
        expect(row).toEqual({ detected_intent: INTENT, count: '2', total_tokens_saved: '10', avg_tokens: 20 });
    });
});

describe('getAILogs / getAIConfigLogs', () => {
    test('newest first with the key name and model; total is a string', async () => {
        const before = Number((await db.getAILogs(1, 0)).total);
        await addLog({ api_config_id: ids.cfg, user_query: 'older', timestamp: new Date(Date.now() - 60000).toISOString() });
        await addLog({ api_config_id: ids.cfg, user_query: 'newer' });
        const page = await db.getAILogs(1, 0);
        expect(typeof page.total).toBe('string');
        expect(Number(page.total)).toBe(before + 2);
        expect(page.logs).toHaveLength(1);
        expect(page.logs[0]).toMatchObject({ user_query: 'newer', api_name: TAG, api_model: 'm-test', customer_number: N });
        expect((await db.getAILogs(1, 1)).logs[0].user_query).not.toBe('newer');
    });

    test('per key: only that key, paged, newest first', async () => {
        const out = await db.getAIConfigLogs(ids.cfg, 10, 0);
        expect(out.total).toBe('2');
        expect(out.logs.map((l) => l.user_query)).toEqual(['newer', 'older']);
        expect(out.logs[0].api_name).toBe(TAG);
        expect((await db.getAIConfigLogs(ids.cfg, 1, 1)).logs.map((l) => l.user_query)).toEqual(['older']);
        expect(await db.getAIConfigLogs(999999999, 5, 0)).toEqual({ logs: [], total: '0' });
    });
});

describe('getAIUsageStats / getAIConfigStats', () => {
    test('per day for the last N days: date as a Date, tokens and count as strings, cost as a number', async () => {
        const before = await db.getAIUsageStats(7);
        await addLog({ total_tokens: 100, cost: 0.25 });
        const after = await db.getAIUsageStats(7);
        expect(after.length).toBeGreaterThanOrEqual(1);
        const last = after[after.length - 1];
        expect(last.date).toBeInstanceOf(Date);
        expect(typeof last.total_tokens).toBe('string');
        expect(typeof last.request_count).toBe('string');
        expect(typeof last.total_cost).toBe('number');
        const sum = (rows, k) => rows.reduce((s, r) => s + Number(r[k] || 0), 0);
        expect(sum(after, 'request_count') - sum(before, 'request_count')).toBe(1);
        expect(sum(after, 'total_tokens') - sum(before, 'total_tokens')).toBe(100);
        // rows are in date order
        const days = after.map((r) => r.date.getTime());
        expect([...days].sort((a, b) => a - b)).toEqual(days);
    });

    test('a log older than the window is not counted', async () => {
        const before = await db.getAIUsageStats(3);
        await addLog({ timestamp: new Date(Date.now() - 10 * 86400000).toISOString() });
        const after = await db.getAIUsageStats(3);
        const count = (rows) => rows.reduce((s, r) => s + Number(r.request_count), 0);
        expect(count(after)).toBe(count(before));
    });

    test('per key totals (keys without logs too)', async () => {
        const row = (await db.getAIConfigStats()).find((r) => r.id === ids.cfg);
        expect(row).toEqual({ id: ids.cfg, name: TAG, model: 'm-test', status: 'active', total_requests: '2', total_tokens: '20', total_cost: 0 });
    });
});

describe('getAIAnalytics', () => {
    test('totals, handovers, average confidence, 7-day trend and top knowledge', async () => {
        const before = await db.getAIAnalytics();
        await addLog({ is_handover: 1, confidence_score: 0.5 });
        await q(`INSERT INTO knowledge_documents (title, content, usage_count) VALUES ($1, 'c', 999999)`, [TAG]);
        const after = await db.getAIAnalytics();
        expect(Object.keys(after)).toEqual(['total_replies', 'handovers', 'avg_confidence', 'daily_trends', 'top_knowledge']);
        expect(typeof after.total_replies).toBe('string');
        expect(Number(after.total_replies)).toBe(Number(before.total_replies) + 1);
        expect(Number(after.handovers)).toBe(Number(before.handovers) + 1);
        expect(typeof after.avg_confidence).toBe('number');
        const today = after.daily_trends[after.daily_trends.length - 1];
        expect(Object.keys(today)).toEqual(['day', 'total', 'handovers']);
        expect(today.day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
        expect(after.top_knowledge[0]).toMatchObject({ title: TAG, usage_count: 999999, type: 'faq', last_used_at: null });
        expect(Object.keys(after.top_knowledge[0])).toEqual(['id', 'title', 'usage_count', 'type', 'last_used_at']);
        expect(after.top_knowledge.length).toBeLessThanOrEqual(5);
    });
});

describe('getDailySentCount', () => {
    test('counts today\'s campaign sends only (not replies, failed sends or yesterday)', async () => {
        const before = await db.getDailySentCount();
        expect(typeof before).toBe('number');
        const now = new Date().toISOString();
        const yesterday = new Date(Date.now() - 2 * 86400000).toISOString();
        await q(
            `INSERT INTO messages (number, text, timestamp, status, type, campaign_id) VALUES
                ($1, 'a', $2, 'sent', 'sent', $4),
                ($1, 'b', $2, 'delivered', 'sent', $4),
                ($1, 'c', $2, 'failed', 'sent', $4),
                ($1, 'd', $2, 'error: x', 'sent', $4),
                ($1, 'e', $2, 'sent', 'sent', NULL),
                ($1, 'f', $3, 'sent', 'sent', $4),
                ($1, 'g', $2, 'received', 'received', $4)`,
            [N, now, yesterday, ids.campaign],
        );
        expect(await db.getDailySentCount()).toBe(before + 2);
    });
});
