/**
 * AI key pool (2026-12-03) against the test DB with fake models: the repository (old db.js shapes + rotation
 * state), the rotation in ai-service.executeAITask (quota -> rest and next key, unsupported -> skip,
 * auth -> disable, .env key last), and the owner-only API (masked keys, add, test, reset, order).
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const aiService = require('../../ai-service');
const pool = require('../../core/ai/pool');
const repo = require('../../core/repositories/ai-configs');
const settings = require('../../core/repositories/settings');
const { AIProviderError } = require('../../core/ai/providers');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const q = async (sql, params) => (await testQuery(sql, params)).rows;
const KEY = (n) => `test-key-${n}-ABCDEFGH${n}`;
let savedEnvKey;
let behaviour = {}; // config name -> (input) => text | throws
const calls = [];

beforeAll(async () => {
    savedEnvKey = process.env.GEMINI_API_KEY;
    process.env.GEMINI_API_KEY = '';
    await testQuery('DELETE FROM ai_api_configs');
    await testQuery("DELETE FROM app_settings WHERE key = 'ai_rotation_mode'");
    jest.spyOn(pool, 'modelFor').mockImplementation((config) => ({
        generateContent: async (input) => {
            calls.push(config.name);
            const fn = behaviour[config.name];
            if (!fn) throw new Error(`no fake for ${config.name}`);
            const text = await fn(input);
            return { response: { text: () => text, usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 } } };
        },
        countTokens: async () => ({ totalTokens: 1 }),
    }));
    jest.spyOn(db, 'logAIInteraction').mockResolvedValue({});
});
afterAll(async () => {
    process.env.GEMINI_API_KEY = savedEnvKey;
    jest.restoreAllMocks();
    await testQuery('DELETE FROM ai_api_configs');
    await testQuery("DELETE FROM app_settings WHERE key = 'ai_rotation_mode'");
});
beforeEach(async () => {
    calls.length = 0;
    behaviour = {};
    pool.resetEnvState();
    await testQuery('DELETE FROM ai_api_configs');
    await testQuery("DELETE FROM app_settings WHERE key = 'ai_rotation_mode'");
});

const add = (name, extra = {}) => repo.addAIConfig({ name, provider: 'google', api_key: KEY(name), model: 'gemini-2.5-flash-lite', capabilities: ['text', 'image', 'audio'], ...extra });
const task = (input = 'hello') => aiService.executeAITask('unit_test', async (model) => {
    const r = await model.generateContent(input);
    return { finalOutput: r.response.text(), inputTokens: 1, outputTokens: 1 };
});
const row = async (id) => (await q('SELECT * FROM ai_api_configs WHERE id = $1', [id]))[0];

describe('repository (old db.js shapes kept)', () => {
    test('add / list / update (masked key ignored) / primary / status / delete', async () => {
        const a = await db.addAIConfig({ name: 'A', api_key: 'k-a' });
        expect(Object.keys(a)).toEqual(['id']);
        expect(await row(a.id)).toMatchObject({ provider: 'google', model: 'gemini-3.5-flash-lite', is_primary: 0, capabilities: ['text'], priority: 100, status: 'active' });
        const b = await db.addAIConfig({ name: 'B', api_key: 'k-b', is_primary: true });
        expect((await db.getAIConfigs()).map((c) => c.name)).toEqual(['B', 'A']);

        expect(await db.updateAIConfig(a.id, { name: 'A2', api_key: 'k-a••••', is_primary: true, bogus: 1 })).toEqual({ success: true });
        expect(await row(a.id)).toMatchObject({ name: 'A2', api_key: 'k-a', is_primary: 1 });
        expect((await row(b.id)).is_primary).toBe(0);
        await db.updateAIConfig(a.id, { api_key: 'k-new', capabilities: ['text', 'image'] });
        expect(await row(a.id)).toMatchObject({ api_key: 'k-new', capabilities: ['text', 'image'] });
        expect(await db.updateAIConfig(a.id, {})).toEqual({ success: true });

        expect(await db.setAIConfigStatus(b.id, 'limit_exceeded', 'quota')).toEqual({ success: true });
        expect((await db.getActiveAIConfigs()).map((c) => c.id)).toEqual([a.id]);
        expect(await db.resetStaleAIConfigs()).toEqual({ changes: 1 });
        expect(await db.deleteAIConfig(b.id)).toEqual({ success: true });
        expect((await db.getAIConfigs()).map((c) => c.id)).toEqual([a.id]);
    });

    test('rotation state: ok clears the rest; failure rests and counts; reset; order', async () => {
        const { id: a } = await add('A');
        const { id: b } = await add('B');
        await repo.markAIConfigFailed(a, new Date(Date.now() + 3600e3), 'quota');
        expect(await row(a)).toMatchObject({ failure_count: 1, last_error: 'quota' });
        expect((await repo.getActiveAIConfigs()).map((c) => c.id)).toEqual([b]);
        await repo.markAIConfigOk(a);
        expect(await row(a)).toMatchObject({ success_count: 1, cooldown_until: null, last_error: null });
        await repo.markAIConfigFailed(a, new Date(Date.now() + 3600e3), 'x');
        await repo.setAIConfigStatus(a, 'error', 'auth');
        expect((await repo.resetAIConfig(a)).changes).toBe(1);
        expect(await row(a)).toMatchObject({ status: 'active', cooldown_until: null, last_error: null });
        await repo.reorderAIConfigs([b, a]);
        expect((await repo.getAIConfigs()).map((c) => c.id)).toEqual([b, a]);
        expect(await repo.getAIConfigById(-1)).toBeNull();
    });
});

describe('rotation in executeAITask', () => {
    test('uses the first key while it works', async () => {
        await add('A');
        await add('B');
        behaviour = { A: () => 'from A', B: () => 'from B' };
        expect(await task()).toBe('from A');
        expect(await task()).toBe('from A');
        expect(calls).toEqual(['A', 'A']);
    });

    test('quota used up: the key rests until its quota returns and the next key answers; then back in the cycle', async () => {
        const { id: a } = await add('A');
        const { id: b } = await add('B');
        behaviour = { A: () => { throw new Error('[429] quota exceeded. Please retry in 2h0m0s'); }, B: () => 'from B' };
        expect(await task()).toBe('from B');
        const resting = await row(a);
        expect(resting.cooldown_until.getTime() - Date.now()).toBeGreaterThan(1.9 * 3600e3);
        expect(resting).toMatchObject({ status: 'active', failure_count: 1 });
        expect(await row(b)).toMatchObject({ success_count: 1 });

        calls.length = 0;
        expect(await task()).toBe('from B');
        expect(calls).toEqual(['B']); // A is skipped while it rests

        await testQuery('UPDATE ai_api_configs SET cooldown_until = now() - interval \'1 second\' WHERE id = $1', [a]);
        behaviour.A = () => 'A is back';
        expect(await task()).toBe('A is back');
        expect((await row(a)).cooldown_until).toBeNull();
    });

    test('a key that cannot read the input is skipped without penalty; a rejected key is disabled', async () => {
        const { id: textOnly } = await add('TextOnly', { capabilities: ['text'] });
        const { id: bad } = await add('Bad');
        await add('Good');
        behaviour = {
            TextOnly: () => { throw new AIProviderError('cannot read audio', { kind: 'unsupported' }); },
            Bad: () => { throw new Error('[401] API_KEY_INVALID'); },
            Good: () => 'transcript',
        };
        expect(await task([{ inlineData: { mimeType: 'audio/ogg', data: 'eA==' } }])).toBe('transcript');
        expect(await row(textOnly)).toMatchObject({ failure_count: 0, cooldown_until: null, status: 'active' });
        expect(await row(bad)).toMatchObject({ status: 'error', failure_count: 1 });
    });

    test('a model closed for the key (404) disables it with a "change the model" message; the next key answers', async () => {
        const { id: old } = await add('Old model');
        await add('B');
        behaviour = {
            'Old model': () => { throw new Error('[404 ] This model models/gemini-2.5-flash-lite is no longer available to new users.'); },
            B: () => 'B answered',
        };
        expect(await task()).toBe('B answered');
        const r = await row(old);
        expect(r).toMatchObject({ status: 'error', cooldown_until: null, failure_count: 1 });
        expect(r.last_error).toContain('is not available for this key: change the model');
    });

    test('all keys resting or failing: a clear error; nothing usable at all: no configs', async () => {
        await add('A');
        behaviour = { A: () => { throw new Error('[429] per day'); } };
        await expect(task()).rejects.toThrow(/AI System Exhausted.*per day/);
        await expect(task()).rejects.toThrow('No AI API configurations available');
        await testQuery('DELETE FROM ai_api_configs');
        behaviour = { A: () => { throw new AIProviderError('no', { kind: 'unsupported' }); } };
        await add('A');
        await expect(task()).rejects.toThrow('No key can read this input');
    });

    test('transient errors are retried once on the same key, then the next key is used', async () => {
        const { id: a } = await add('A');
        await add('B');
        let n = 0;
        behaviour = { A: () => { n += 1; throw new Error('[503] Service Unavailable'); }, B: () => 'B ok' };
        expect(await task()).toBe('B ok');
        expect(n).toBe(2);
        expect((await row(a)).cooldown_until).not.toBeNull();
    });

    test('the .env key is the last resort and rests too', async () => {
        process.env.GEMINI_API_KEY = 'env-key-123456789';
        try {
            await add('A');
            behaviour = { A: () => { throw new Error('[429] retry in 30s'); }, 'Environment Key (.env)': () => 'env answered' };
            expect(await task()).toBe('env answered');
            expect(pool.envStatus()).toMatchObject({ resting_until: null });
            behaviour['Environment Key (.env)'] = () => { throw new Error('[429] quota per day'); };
            await expect(task()).rejects.toThrow('AI System Exhausted');
            expect(pool.envStatus().resting_until).not.toBeNull();
            await testQuery('DELETE FROM ai_api_configs');
            await expect(task()).rejects.toThrow('No AI API configurations available');
        } finally {
            process.env.GEMINI_API_KEY = '';
        }
    });

    test('round robin spreads the work: the least recently used key first', async () => {
        await add('A');
        await add('B');
        await settings.setSetting('ai_rotation_mode', 'round_robin');
        behaviour = { A: () => 'A', B: () => 'B' };
        const answers = [await task(), await task(), await task()];
        expect(answers).toEqual(['A', 'B', 'A']);
    });
});

describe('owner API', () => {
    test('only the owner (ai.config) may see or change keys', async () => {
        const manager = await authedRequest(app, 'manager');
        await manager.get('/api/ai-brain/configs').expect(403);
        await manager.post('/api/ai-brain/configs').send({ api_key: 'x' }).expect(403);
    });

    test('list never shows the key; add with presets; edit; order; rotation; test; reset; delete', async () => {
        const owner = await authedRequest(app, 'superadmin');
        const providers = (await owner.get('/api/ai-brain/configs/providers').expect(200)).body;
        expect(providers.providers.map((p) => p.id)).toEqual(expect.arrayContaining(['google', 'groq', 'github', 'openrouter', 'custom']));

        await owner.post('/api/ai-brain/configs').send({ provider: 'groq' }).expect(400);
        await owner.post('/api/ai-brain/configs').send({ provider: 'custom', api_key: 'k' }).expect(400);
        // several keys pasted into one field, or a Google key with the wrong shape: refused with a reason
        const merged = (await owner.post('/api/ai-brain/configs').send({ provider: 'google', api_key: 'AIzaSECRETSECRETxxxxxxxxxxxxxxxxxxx1234,AIzaSECRETSECRETxxxxxxxxxxxxxxxxxxx5678' }).expect(400)).body;
        expect(merged.error).toContain('একাধিক key');
        expect((await owner.post('/api/ai-brain/configs').send({ provider: 'google', api_key: 'AIzaTooShort' }).expect(400)).body.error).toContain('৩৯ অক্ষর');
        await owner.post('/api/ai-brain/configs').send({ provider: 'groq', api_key: 'gsk_a gsk_b' }).expect(400);
        const groq = (await owner.post('/api/ai-brain/configs').send({ provider: 'groq', api_key: 'gsk_SECRETSECRET9876' }).expect(200)).body.id;
        const gem = (await owner.post('/api/ai-brain/configs').send({ provider: 'google', name: 'Gemini 1', api_key: 'AIzaSECRETSECRETxxxxxxxxxxxxxxxxxxx1234', capabilities: ['text', 'image', 'bogus'] }).expect(200)).body.id;
        expect(await row(groq)).toMatchObject({ name: 'Groq gsk_••••9876', base_url: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile', capabilities: ['text'] });
        expect(await row(gem)).toMatchObject({ base_url: null, capabilities: ['text', 'image'] });

        const list = (await owner.get('/api/ai-brain/configs').expect(200)).body;
        expect(JSON.stringify(list)).not.toContain('SECRETSECRET');
        expect(list.configs.find((c) => c.id === gem)).toMatchObject({ api_key_masked: 'AIza••••1234', state: 'ready' });
        expect(list).toMatchObject({ rotation_mode: 'failover', env: null });

        await owner.put(`/api/ai-brain/configs/${gem}`).send({ api_key: 'AIza••••1234', model: 'gemma-4-31b-it', capabilities: ['zzz'] }).expect(200);
        expect(await row(gem)).toMatchObject({ api_key: 'AIzaSECRETSECRETxxxxxxxxxxxxxxxxxxx1234', model: 'gemma-4-31b-it', capabilities: ['text'] });
        await owner.put(`/api/ai-brain/configs/${gem}`).send({ api_key: 'AIzaA,AIzaB' }).expect(400);
        expect((await row(gem)).api_key).toBe('AIzaSECRETSECRETxxxxxxxxxxxxxxxxxxx1234'); // unchanged
        await owner.put('/api/ai-brain/configs/reorder').send({ ids: [gem, groq] }).expect(200);
        expect((await owner.get('/api/ai-brain/configs').expect(200)).body.configs.map((c) => c.id)).toEqual([gem, groq]);
        expect((await owner.put('/api/ai-brain/configs/rotation').send({ mode: 'round_robin' }).expect(200)).body.rotation_mode).toBe('round_robin');

        behaviour = { 'Gemini 1': () => 'OK', 'Groq gsk_••••9876': () => { throw new Error('[429] Rate limit reached, try again in 1m0s'); } };
        expect((await owner.post(`/api/ai-brain/configs/${gem}/test`).send({}).expect(200)).body).toMatchObject({ ok: true, reply: 'OK', kind: 'text' });
        const failed = (await owner.post(`/api/ai-brain/configs/${groq}/test`).send({ kind: 'image' }).expect(200)).body;
        expect(failed).toMatchObject({ ok: false, kind: 'quota' });
        expect((await owner.get('/api/ai-brain/configs').expect(200)).body.configs.find((c) => c.id === groq)).toMatchObject({ state: 'resting' });
        await owner.post(`/api/ai-brain/configs/${groq}/reset`).expect(200);
        expect((await owner.get('/api/ai-brain/configs').expect(200)).body.configs.find((c) => c.id === groq).state).toBe('ready');
        await owner.post('/api/ai-brain/configs/999999/test').send({}).expect(404);

        await owner.delete(`/api/ai-brain/configs/${groq}`).expect(200);
        expect(await row(groq)).toBeUndefined();
    });
});
