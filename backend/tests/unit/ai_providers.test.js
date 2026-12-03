// AI key pool: provider adapters and the error / rest rules (core/ai/providers.js), no network.
const providers = require('../../core/ai/providers');

const { createModel, classifyError, cooldownUntil, retrySecondsFromMessage, nextPacificMidnight, needsOf, maskKey, AIProviderError } = providers;

const png = { inlineData: { mimeType: 'image/png', data: Buffer.from('png').toString('base64') } };
const ogg = { inlineData: { mimeType: 'audio/ogg; codecs=opus', data: Buffer.from('ogg').toString('base64') } };

const fakeResponse = (status, body, headers = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    statusText: 'x',
    headers: { get: (h) => headers[h.toLowerCase()] ?? null },
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
});

describe('error rules', () => {
    test.each([
        [{ status: 429, message: 'x' }, 'quota'],
        [new Error('[429 ] You exceeded your current quota, ... PerDay'), 'quota'],
        [new Error('RESOURCE_EXHAUSTED'), 'quota'],
        [new Error('[401] chat: invalid api key'), 'auth'],
        [new Error('API_KEY_INVALID'), 'auth'],
        [new Error('[503] Service Unavailable'), 'transient'],
        [new Error('fetch failed'), 'transient'],
        [new AIProviderError('cannot read audio', { kind: 'unsupported' }), 'unsupported'],
        [new Error('[400] bad request'), 'other'],
        [new Error('[404 ] This model models/gemini-2.5-flash-lite is no longer available to new users. Please update your code'), 'model'],
        [{ status: 404, message: '[404] chat: The model `llama-9` does not exist' }, 'model'],
        [new Error('models/foo is not found for API version v1beta'), 'model'],
    ])('%s -> %s', (err, kind) => {
        expect(classifyError(err)).toBe(kind);
    });

    test('retry time from Google and OpenAI style messages', () => {
        expect(retrySecondsFromMessage('Please retry in 6h22m12.638064213s.')).toBe(22933);
        expect(retrySecondsFromMessage('{"retryDelay":"22932s"}')).toBe(22932);
        expect(retrySecondsFromMessage('Please try again in 1m30s')).toBe(90);
        expect(retrySecondsFromMessage('no hint')).toBeNull();
    });

    test('rest periods: provider time, daily limit -> Pacific midnight, minute limit, transient, other', () => {
        const now = new Date('2026-12-03T01:40:00Z');
        expect(cooldownUntil(new Error('quota ... retry in 10s'), 'quota', now).toISOString()).toBe('2026-12-03T01:40:15.000Z');
        expect(cooldownUntil(new AIProviderError('[429]', { status: 429, retryAfterSec: 20 }), 'quota', now).toISOString()).toBe('2026-12-03T01:40:25.000Z');
        expect(cooldownUntil(new Error('requests per day exceeded'), 'quota', now).toISOString()).toBe('2026-12-03T08:00:00.000Z');
        expect(cooldownUntil(new Error('rate limit'), 'quota', now).toISOString()).toBe('2026-12-03T01:41:00.000Z');
        expect(cooldownUntil(new Error('503'), 'transient', now).toISOString()).toBe('2026-12-03T01:41:00.000Z');
        expect(cooldownUntil(new Error('x'), 'other', now).toISOString()).toBe('2026-12-03T01:50:00.000Z');
        expect(cooldownUntil(new Error('x'), 'auth', now)).toBeNull();
        expect(cooldownUntil(new Error('x'), 'model', now)).toBeNull();
        expect(nextPacificMidnight(new Date('2026-07-01T12:00:00Z')).toISOString()).toBe('2026-07-02T07:00:00.000Z'); // PDT
    });

    test('masking and input needs', () => {
        expect(maskKey('AIzaSyABCDEFGHIJKLMNOP1234')).toBe('AIza••••1234');
        expect(maskKey('short')).toBe('••••');
        expect(needsOf('hi')).toEqual({ image: false, audio: false });
        expect(needsOf([png, { text: 'x' }])).toEqual({ image: true, audio: false });
        expect(needsOf({ contents: [{ parts: [ogg] }] })).toEqual({ image: false, audio: true });
    });
});

describe('OpenAI-compatible adapter', () => {
    const base = { id: 1, name: 'Groq 1', provider: 'groq', api_key: 'gsk_test', model: 'llama-3.3-70b-versatile', capabilities: ['text'] };

    test('text: chat/completions with a bearer key; reply and usage in the Gemini shape', async () => {
        const fetch = jest.fn(async () => fakeResponse(200, { choices: [{ message: { content: ' হ্যাঁ, আছে। ' } }], usage: { prompt_tokens: 12, completion_tokens: 3 } }));
        const model = createModel(base, { fetch });
        const out = await model.generateContent('ইলিশ আছে?');
        expect(out.response.text()).toBe('হ্যাঁ, আছে।');
        expect(out.response.usageMetadata).toEqual({ promptTokenCount: 12, candidatesTokenCount: 3 });
        const [url, init] = fetch.mock.calls[0];
        expect(url).toBe('https://api.groq.com/openai/v1/chat/completions');
        expect(init.headers.Authorization).toBe('Bearer gsk_test');
        expect(JSON.parse(init.body)).toEqual({ model: 'llama-3.3-70b-versatile', messages: [{ role: 'user', content: 'ইলিশ আছে?' }] });
        expect((await model.countTokens('abcdefgh')).totalTokens).toBe(2);
    });

    test('image parts become data URLs (vision keys only)', async () => {
        const fetch = jest.fn(async () => fakeResponse(200, { choices: [{ message: { content: 'red' } }] }));
        const vision = createModel({ ...base, provider: 'github', model: 'openai/gpt-4o-mini', capabilities: ['text', 'image'] }, { fetch });
        await vision.generateContent([png, { text: 'colour?' }]);
        const body = JSON.parse(fetch.mock.calls[0][1].body);
        expect(fetch.mock.calls[0][0]).toBe('https://models.github.ai/inference/chat/completions');
        expect(body.messages[0].content).toEqual([
            { type: 'image_url', image_url: { url: `data:image/png;base64,${png.inlineData.data}` } },
            { type: 'text', text: 'colour?' },
        ]);
        await expect(createModel(base, { fetch }).generateContent([png])).rejects.toMatchObject({ kind: 'unsupported' });
    });

    test('audio: a Whisper key transcribes; other keys cannot read audio, Whisper cannot answer text', async () => {
        const fetch = jest.fn(async () => fakeResponse(200, { text: ' দুই কেজি ইলিশ ' }));
        const whisper = createModel({ ...base, model: 'whisper-large-v3', capabilities: ['audio'] }, { fetch });
        const out = await whisper.generateContent([ogg, { text: 'Transcribe this' }]);
        expect(out.response.text()).toBe('দুই কেজি ইলিশ');
        expect(fetch.mock.calls[0][0]).toBe('https://api.groq.com/openai/v1/audio/transcriptions');
        const form = fetch.mock.calls[0][1].body;
        expect(form.get('model')).toBe('whisper-large-v3');
        expect(form.get('file').type).toBe('audio/ogg');
        await expect(whisper.generateContent('hello')).rejects.toMatchObject({ kind: 'unsupported' });
        await expect(createModel({ ...base, capabilities: ['text', 'audio'] }, { fetch }).generateContent([ogg])).rejects.toMatchObject({ kind: 'unsupported' });
        await expect(createModel(base, { fetch }).generateContent([ogg])).rejects.toMatchObject({ kind: 'unsupported' });
    });

    test('HTTP errors carry the status and Retry-After; a custom provider needs a base URL', async () => {
        const fetch = jest.fn(async () => fakeResponse(429, 'Rate limit reached for requests per day', { 'retry-after': '120' }));
        const err = await createModel(base, { fetch }).generateContent('x').catch((e) => e);
        expect(err).toMatchObject({ status: 429, retryAfterSec: 120 });
        expect(classifyError(err)).toBe('quota');
        expect(err.message).toContain('[429] chat');
        expect(() => createModel({ ...base, provider: 'custom', base_url: '' })).toThrow('no API address');
        const custom = createModel({ ...base, provider: 'custom', base_url: 'https://llm.example.test/v1/' }, { fetch: jest.fn(async () => fakeResponse(200, { choices: [] })) });
        expect((await custom.generateContent('x')).response.text()).toBe('');
    });
});

describe('Google adapter', () => {
    const FakeGen = jest.fn(function FakeGen(key) {
        this.key = key;
        this.getGenerativeModel = ({ model }) => ({
            model,
            generateContent: jest.fn(async () => ({ response: { text: () => `ok from ${model}` } })),
            countTokens: jest.fn(async () => { throw new Error('countTokens not supported'); }),
        });
    });

    test('passes through to Gemini; a text-only Gemma key refuses audio before calling Google', async () => {
        const gemini = createModel({ provider: 'google', api_key: 'k', model: 'gemini-2.5-flash-lite', capabilities: ['text', 'image', 'audio'] }, { GoogleGenerativeAI: FakeGen });
        expect((await gemini.generateContent([ogg])).response.text()).toBe('ok from gemini-2.5-flash-lite');
        expect((await gemini.countTokens('abcd')).totalTokens).toBe(1); // falls back to an estimate
        const gemma = createModel({ name: 'Gemma', provider: 'google', api_key: 'k', model: 'gemma-4-31b-it', capabilities: ['text', 'image'] }, { GoogleGenerativeAI: FakeGen });
        await expect(gemma.generateContent([ogg])).rejects.toMatchObject({ kind: 'unsupported' });
        expect(createModel({ provider: 'google', api_key: 'k', model: '' }, { GoogleGenerativeAI: FakeGen })).toBeTruthy();
    });
});
