/**
 * AI usage tracking (2026-12-03): every call through ai-service.executeAITask is logged with its key, provider,
 * model and the provider's real token counts (no extra countTokens requests); failed calls are logged too.
 * The usage summary / recent-calls queries and their API are checked against the test DB.
 */
'use strict';

const app = require('../../server');
const aiService = require('../../ai-service');
const pool = require('../../core/ai/pool');
const repo = require('../../core/repositories/ai-configs');
const usage = require('../../core/repositories/ai-usage');
const { estimateCost } = require('../../core/ai/pricing');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const q = async (sql, params) => (await testQuery(sql, params)).rows;
let savedEnvKey;
let behaviour = {};
const countTokensCalls = [];

beforeAll(async () => {
    savedEnvKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = '';
    jest.spyOn(pool, 'modelFor').mockImplementation((config) => ({
        generateContent: async (input) => behaviour[config.name](input),
        countTokens: async () => { countTokensCalls.push(config.name); return { totalTokens: 999 }; },
    }));
});
afterAll(async () => {
    process.env.GEMINI_API_KEY = savedEnvKey;
    jest.restoreAllMocks();
    await testQuery('DELETE FROM ai_api_configs');
    await testQuery("DELETE FROM ai_logs WHERE purpose LIKE 'b43u_%'");
});
beforeEach(async () => {
    behaviour = {};
    countTokensCalls.length = 0;
    pool.resetEnvState();
    await testQuery('DELETE FROM ai_api_configs');
    await testQuery("DELETE FROM ai_logs WHERE purpose LIKE 'b43u_%'");
});

const answer = (text, promptTokenCount, candidatesTokenCount, thoughtsTokenCount = 0) => ({
    response: { text: () => text, usageMetadata: { promptTokenCount, candidatesTokenCount, thoughtsTokenCount } },
});
// The usual task shape in ai-service: countTokens before and after, generateContent in between
const task = (purpose) => aiService.executeAITask(purpose, async (model) => {
    const inputTokens = await model.countTokens('prompt');
    const result = await model.generateContent('prompt');
    const text = result.response.text();
    const outputTokens = await model.countTokens(text);
    return { finalOutput: text, inputTokens: inputTokens.totalTokens, outputTokens: outputTokens.totalTokens, metadata: { customer_number: '8801700000001' } };
});
const logs = (purpose) => q('SELECT * FROM ai_logs WHERE purpose = $1 ORDER BY id', [purpose]);

describe('logging', () => {
    test('a successful call is logged with key / provider / model, the real tokens and the paid-tier estimate', async () => {
        await repo.addAIConfig({ name: 'Gemini A', provider: 'google', api_key: 'k-a', model: 'gemini-2.5-flash-lite', capabilities: ['text'] });
        behaviour = { 'Gemini A': () => answer('ok', 1200, 80, 20) };
        expect(await task('b43u_reply')).toBe('ok');
        await new Promise((r) => setTimeout(r, 100)); // logging is not awaited by the task
        const [row] = await logs('b43u_reply');
        expect(row).toMatchObject({
            status: 'ok', provider: 'google', model: 'gemini-2.5-flash-lite', key_label: 'Gemini A',
            input_tokens: 1200, output_tokens: 100, total_tokens: 1300, customer_number: '8801700000001', error_kind: null,
        });
        expect(Number(row.cost)).toBeCloseTo(estimateCost('gemini-2.5-flash-lite', 1200, 100), 6);
        expect(countTokensCalls).toEqual([]); // no countTokens requests to the provider any more
    });

    test('failed calls are logged (quota on the first key), the next key answers', async () => {
        await repo.addAIConfig({ name: 'Gemini A', provider: 'google', api_key: 'k-a', model: 'gemini-2.5-flash-lite', capabilities: ['text'] });
        await repo.addAIConfig({ name: 'Groq B', provider: 'groq', api_key: 'k-b', model: 'llama-3.3-70b-versatile', capabilities: ['text'] });
        behaviour = {
            'Gemini A': () => { throw new Error('[429] quota exceeded, retry in 1h0m0s'); },
            'Groq B': () => answer('from groq', 300, 40),
        };
        expect(await task('b43u_switch')).toBe('from groq');
        await new Promise((r) => setTimeout(r, 100));
        const rows = await logs('b43u_switch');
        expect(rows.map((r) => [r.key_label, r.status, r.error_kind, r.total_tokens])).toEqual([
            ['Gemini A', 'error', 'quota', 0],
            ['Groq B', 'ok', null, 340],
        ]);
        expect(rows[0].error_message).toContain('[429] quota exceeded');
    });

    test('a task without a provider answer (cache hit) keeps its own counts; unknown models have no estimate', async () => {
        await repo.addAIConfig({ name: 'Custom', provider: 'custom', base_url: 'https://x.test/v1', api_key: 'k', model: 'my-model', capabilities: ['text'] });
        await aiService.executeAITask('b43u_cache', async () => ({ finalOutput: 'cached', inputTokens: 0, outputTokens: 0 }));
        await new Promise((r) => setTimeout(r, 100));
        const [row] = await logs('b43u_cache');
        expect(row).toMatchObject({ status: 'ok', input_tokens: 0, output_tokens: 0, cost: null, key_label: 'Custom' });
        expect(estimateCost('gemma-4-31b-it', 1000, 1000)).toBe(0);
        expect(estimateCost('meta-llama/llama-3.3-70b-instruct:free', 1000, 1000)).toBe(0);
    });
});

test('a key deleted while its call ran: the log row is kept without the key id', async () => {
    const { id } = await repo.addAIConfig({ name: 'Gone', provider: 'google', api_key: 'k-gone', model: 'gemini-2.5-flash-lite' });
    await repo.deleteAIConfig(id);
    const out = await usage.logAIInteraction({ api_config_id: id, purpose: 'b43u_gone', key_label: 'Gone', input_tokens: 5, output_tokens: 1 });
    const [row] = await logs('b43u_gone');
    expect(row).toMatchObject({ id: out.id, api_config_id: null, key_label: 'Gone', total_tokens: 6, status: 'ok' });
    await expect(usage.logAIInteraction({ purpose: 'b43u_bad', status: 'ok', input_tokens: 'x' })).rejects.toThrow();
});

describe('summary and recent calls', () => {
    beforeEach(async () => {
        const add = (purpose, key, model, status, inT, outT, kind = null, ago = '0 hours') => testQuery(
            `INSERT INTO ai_logs (purpose, key_label, provider, model, status, error_kind, input_tokens, output_tokens, total_tokens, cost, latency, "timestamp")
             VALUES ($1, $2, 'google', $3, $4, $5, $6::int, $7::int, $6::int + $7::int, 0.001, 900, now() - $8::interval)`,
            [purpose, key, model, status, kind, inT, outT, ago]);
        await add('b43u_reply', 'K1', 'gemini-2.5-flash-lite', 'ok', 1000, 100);
        await add('b43u_reply', 'K1', 'gemini-2.5-flash-lite', 'error', 0, 0, 'quota');
        await add('b43u_reply', 'K2', 'gemma-4-31b-it', 'ok', 500, 50);
        await add('b43u_photo', 'K1', 'gemini-2.5-flash-lite', 'ok', 300, 10, null, '3 days');
        await add('b43u_photo', 'K1', 'gemini-2.5-flash-lite', 'ok', 300, 10, null, '40 days');
    });

    const ours = (rows, field) => rows.filter((r) => String(r[field]).startsWith('b43u_') || ['K1', 'K2'].includes(r[field]));

    test('7 days: totals, by task, by key, errors; 40-day-old rows are outside', async () => {
        const s = await usage.getUsageSummary({ days: 7 });
        expect(s.days).toBe(7);
        const purposes = Object.fromEntries(ours(s.byPurpose, 'purpose').map((r) => [r.purpose, r]));
        expect(purposes.b43u_reply).toMatchObject({ calls: 3, ok: 2, failed: 1, quota_errors: 1, input_tokens: 1500, output_tokens: 150 });
        expect(purposes.b43u_photo).toMatchObject({ calls: 1, ok: 1, input_tokens: 300 });
        const keys = Object.fromEntries(ours(s.byKey, 'key_label').map((r) => [`${r.key_label}/${r.model}`, r]));
        expect(keys['K1/gemini-2.5-flash-lite']).toMatchObject({ calls: 3, failed: 1, quota_errors: 1 });
        expect(keys['K2/gemma-4-31b-it']).toMatchObject({ calls: 1, ok: 1 });
        expect(s.errors.find((e) => e.error_kind === 'quota').count).toBeGreaterThanOrEqual(1);
        expect(s.totals.calls).toBeGreaterThanOrEqual(4);
        expect(typeof s.totals.input_tokens).toBe('number');
        expect(s.byDay.length).toBeGreaterThanOrEqual(1);
    });

    test("today's calls per model (Pacific day) and 30 days including older rows", async () => {
        const today = await usage.getUsageSummary({ days: 1 });
        const lite = today.todayByModel.find((r) => r.model === 'gemini-2.5-flash-lite');
        expect(lite.calls).toBeGreaterThanOrEqual(2);
        const month = await usage.getUsageSummary({ days: 30 });
        expect(ours(month.byPurpose, 'purpose').find((r) => r.purpose === 'b43u_photo').calls).toBe(1); // 40 days ago is out
        expect((await usage.getUsageSummary({ days: 'x' })).days).toBe(7);
        expect((await usage.getUsageSummary({ days: 9999 })).days).toBe(365);
    });

    test('recent calls: newest first, filters and paging', async () => {
        const all = await usage.getRecentCalls({ purpose: 'b43u_reply' });
        expect(all.total).toBe(3);
        expect(all.calls[0]).toEqual(expect.objectContaining({ purpose: 'b43u_reply', key_label: expect.any(String) }));
        expect((await usage.getRecentCalls({ purpose: 'b43u_reply', status: 'error' })).calls.map((c) => c.error_kind)).toEqual(['quota']);
        expect((await usage.getRecentCalls({ purpose: 'b43u_reply', key: 'K2' })).total).toBe(1);
        expect((await usage.getRecentCalls({ purpose: 'b43u_reply', limit: 1, offset: 1 })).calls).toHaveLength(1);
        expect((await usage.getRecentCalls({ purpose: 'b43u_photo', days: 90 })).total).toBe(2);
    });

    test('API: managers and the owner see usage (no keys in it); accountants do not', async () => {
        const manager = await authedRequest(app, 'manager');
        const res = (await manager.get('/api/ai-brain/usage?days=7').expect(200)).body;
        expect(res).toMatchObject({ success: true, days: 7 });
        expect(JSON.stringify(res)).not.toMatch(/api_key/);
        const calls = (await manager.get('/api/ai-brain/usage/calls?purpose=b43u_reply&status=error').expect(200)).body;
        expect(calls.calls).toHaveLength(1);
        const accountant = await authedRequest(app, 'accountant');
        await accountant.get('/api/ai-brain/usage').expect(403);
    });
});
