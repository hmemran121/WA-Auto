// B-5.5: core/messaging/auto-reply.js with a fake model and fake stores (no DB, no network).
const { runAutoReply, isHandoverRequest, normalizeQuery, HANDOVER_CONFIRMATION } = require('../../core/messaging/auto-reply');

const FROM = '8801711000111@c.us';
const NUMBER = '8801711000111';

/** Fake dependencies; every call is recorded. `over` replaces any part. */
const makeDeps = (over = {}) => {
    const calls = { emits: [], chatEmits: [], push: [], queued: [], timers: [], debug: [] };
    const db = {
        getBusinessProfile: jest.fn().mockResolvedValue({ ai_auto_reply_enabled: 'true', company_name: 'Fresh Flow' }),
        getCustomerAIStatus: jest.fn().mockResolvedValue({ ai_paused: 0 }),
        updateCustomerAIStatusByNumber: jest.fn().mockResolvedValue(),
        getCachedAIResponse: jest.fn().mockResolvedValue(null),
        getSetting: jest.fn().mockResolvedValue('0.9'),
        getEnhancedConversationContext: jest.fn().mockResolvedValue({ fullContext: 'history...', currentSummary: '', rawCount: 1 }),
        updateCustomerIntel: jest.fn().mockResolvedValue(),
        getCustomerByNumber: jest.fn().mockResolvedValue({ interest_score: 50, price_sensitivity_score: 90 }),
        updateCustomerMetrics: jest.fn().mockResolvedValue(),
        getIntents: jest.fn().mockResolvedValue([{ intent_tag: 'PRICE_LIST', media_url: '/uploads/list.jpg', media_type: 'image/jpeg' }]),
        addOutgoingQueue: jest.fn(async (...args) => { calls.queued.push(args); }),
        addAIRetryTask: jest.fn().mockResolvedValue(),
        ...(over.db || {}),
    };
    const deps = {
        db,
        aiService: { generateAutoReply: jest.fn().mockResolvedValue({ reply: 'ইলিশ আজ ১২০০ টাকা কেজি।', handover: false, action: null }) },
        vectorService: {
            generateEmbedding: jest.fn().mockResolvedValue([0.1, 0.2]),
            getSemanticCachedResponse: jest.fn().mockResolvedValue(null),
            getCatalogVersion: jest.fn().mockResolvedValue('v7'),
            getUnifiedContextWithEmb: jest.fn().mockResolvedValue('catalog context'),
            setSemanticCachedResponse: jest.fn().mockResolvedValue(),
            getUnifiedContext: jest.fn().mockResolvedValue('catalog context'),
        },
        chatAi: {
            autoSummarizeIfDue: jest.fn((key, done) => done({ at: '2026-12-02T10:00:00Z' })),
            transcribe: jest.fn().mockResolvedValue({ id: 42, number: NUMBER, transcript: 'দুই কেজি ইলিশ দিবেন', cached: false }),
            describeImage: jest.fn().mockResolvedValue({ id: 42, number: NUMBER, description: 'সম্ভবত একটি বড় ইলিশ মাছ', cached: false }),
        },
        UPLOADS_DIR: '/srv/uploads',
        webPush: { notify: jest.fn((...a) => { calls.push.push(a); return Promise.resolve(); }) },
        emitToChat: jest.fn((io, ev, payload) => calls.chatEmits.push([ev, payload])),
        io: { emit: jest.fn((ev, payload) => calls.emits.push([ev, payload])) },
        createAiDraft: jest.fn(),
        draftReplyText: jest.fn((order) => `draft #${order.id} received`),
        phoneFormatter: { formatNumber: (n) => String(n).split('@')[0] },
        debugLog: jest.fn((m) => calls.debug.push(m)),
        setTimeout: (fn, ms) => calls.timers.push({ fn, ms }),
        setImmediate: (fn) => fn(),
        ...over,
        db,
    };
    return { deps, calls };
};

const msg = (text, extra = {}) => ({
    from: FROM, cleanFrom: NUMBER, text, notifyName: 'Rahim', whatsappId: 'false_wid_1', savedMsgId: 42,
    timestamp: '2026-12-02T10:00:00.000Z', ...extra,
});
const flushTimers = async (calls) => { for (const t of calls.timers) await t.fn(); };

let logSpy; let errSpy;
beforeEach(() => {
    logSpy = jest.spyOn(console, 'log').mockImplementation(() => {});
    errSpy = jest.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { logSpy.mockRestore(); errSpy.mockRestore(); });

describe('guards', () => {
    test('AI switched off in the business profile: nothing happens', async () => {
        const { deps } = makeDeps({ db: { getBusinessProfile: jest.fn().mockResolvedValue({ ai_auto_reply_enabled: 'false' }) } });
        expect(await runAutoReply(deps, msg('price of hilsa?'))).toEqual({ status: 'off' });
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
    });

    test('AI paused for this customer: nothing happens', async () => {
        const { deps } = makeDeps({ db: { getCustomerAIStatus: jest.fn().mockResolvedValue({ ai_paused: 1 }) } });
        expect((await runAutoReply(deps, msg('price of hilsa?'))).status).toBe('off');
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
    });

    test('never answers in groups', async () => {
        const { deps, calls } = makeDeps();
        expect((await runAutoReply(deps, msg('price of hilsa?', { from: '120363400000000777@g.us' }))).status).toBe('off');
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
        expect(calls.timers).toEqual([]);
    });

    test('a message without text (e.g. media only) is not answered', async () => {
        const { deps } = makeDeps();
        expect((await runAutoReply(deps, msg(''))).status).toBe('off');
    });

    test('internal system task strings are ignored', async () => {
        const { deps } = makeDeps();
        expect((await runAutoReply(deps, msg('Task: auto_reply'))).status).toBe('system-task');
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
    });
});

describe('handover', () => {
    test.each(['I want to talk to human', 'মানুষের সাথে কথা বলব', 'customer care please'])('"%s" asks for a human: flag, alert, push, a short confirmation, no AI reply', async (text) => {
        const { deps, calls } = makeDeps();
        expect((await runAutoReply(deps, msg(text))).status).toBe('handover');
        expect(deps.db.updateCustomerAIStatusByNumber).toHaveBeenCalledWith(FROM, { handover_requested: 1 });
        expect(calls.chatEmits).toEqual([['handover_alert', { number: FROM, name: 'Rahim' }]]);
        expect(calls.push[0][1]).toMatchObject({ type: 'handover', chatKey: FROM, body: 'Rahim' });
        expect(calls.queued).toEqual([[`${NUMBER}@c.us`, HANDOVER_CONFIRMATION, null, {}, { customer_number: NUMBER, contactName: 'Rahim', kind: 'handover_confirmation' }]]);
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
    });

    test('the model can hand over too (with its reply still sent)', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'একজন সহকর্মী আসছেন।', handover: true, action: null });
        expect((await runAutoReply(deps, msg('my fish was bad yesterday'))).status).toBe('queued');
        expect(deps.db.updateCustomerAIStatusByNumber).toHaveBeenCalledWith(NUMBER, { handover_requested: 1 });
        expect(calls.chatEmits[0]).toEqual(['handover_alert', { number: NUMBER, name: 'Rahim' }]);
        expect(calls.timers).toHaveLength(1);
    });

    test('a confirmation that cannot be queued still leaves the staff alert', async () => {
        const { deps, calls } = makeDeps({ db: { addOutgoingQueue: jest.fn().mockRejectedValue(new Error('db down')) } });
        expect((await runAutoReply(deps, msg('customer care please'))).status).toBe('handover');
        expect(calls.chatEmits).toHaveLength(1);
        expect(deps.db.addAIRetryTask).not.toHaveBeenCalled();
    });

    test.each(['need an agent', 'মালিকের সাথে কথা বলতে চাই', 'মানুষের সঙ্গে কথা বলব', 'একজন মানুষ দেন', 'ম্যানেজারকে দিন',
        'কাস্টমার কেয়ারে কথা বলবো', 'manusher sathe kotha bolte chai', 'প্রতিনিধির সাথে যোগাযোগ করতে চাই', 'can I talk to a real person?',
    ])('asks for a human: %s', (t) => expect(isHandoverRequest(t)).toBe(true));

    test.each(['2 kg hilsa', '৫ জন মানুষের জন্য কত কেজি লাগবে?', 'আমরা ১০ জন মানুষ, কত কেজি নিব?', 'মাছ কি মানুষের খাওয়ার উপযোগী?',
        'আপনারা কি দোকানের মালিক?', 'humane society', 'reagents', 'মানুষ বলে আপনাদের মাছ ভালো',
    ])('an ordinary question: %s', (t) => expect(isHandoverRequest(t)).toBe(false));
});

describe('cache layers', () => {
    test('exact cache hit: no model call, the cached reply is queued, cached intel is ignored', async () => {
        const { deps, calls } = makeDeps({ db: { getCachedAIResponse: jest.fn().mockResolvedValue({ response_text: JSON.stringify({ reply: 'cached answer', intel: { tags: ['fresh'] } }) }) } });
        const out = await runAutoReply(deps, msg('Price of Hilsa?'));
        expect(out.status).toBe('queued');
        expect(out.aiResult).toMatchObject({ reply: 'cached answer', cached: true, handover: false, action: null });
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
        expect(deps.vectorService.generateEmbedding).not.toHaveBeenCalled();
        expect(deps.db.updateCustomerIntel).not.toHaveBeenCalled(); // the intel is about whoever asked first
        await flushTimers(calls);
        expect(calls.queued).toEqual([[`${NUMBER}@c.us`, 'cached answer', null, {}, { customer_number: NUMBER, contactName: 'Rahim' }]]);
    });

    test('exact cache hit with plain text is used as the reply', async () => {
        const { deps } = makeDeps({ db: { getCachedAIResponse: jest.fn().mockResolvedValue({ response_text: 'plain cached text' }) } });
        expect((await runAutoReply(deps, msg('hello'))).aiResult).toEqual({ reply: 'plain cached text', handover: false, action: null, cached: true });
    });

    test('a cache lookup error is ignored and the model answers', async () => {
        const { deps } = makeDeps({ db: { getCachedAIResponse: jest.fn().mockRejectedValue(new Error('db down')), getSetting: jest.fn().mockRejectedValue(new Error('x')) } });
        expect((await runAutoReply(deps, msg('hello'))).status).toBe('queued');
        expect(deps.aiService.generateAutoReply).toHaveBeenCalled();
    });

    test('semantic cache hit (object) is served without the model', async () => {
        const { deps } = makeDeps();
        deps.vectorService.getSemanticCachedResponse.mockResolvedValue({ reply: 'semantic answer' });
        const out = await runAutoReply(deps, msg('what are your opening hours'));
        expect(out.aiResult).toMatchObject({ reply: 'semantic answer', cached: true });
        expect(deps.vectorService.getSemanticCachedResponse).toHaveBeenCalledWith('what are your opening hours', null, 'default', [0.1, 0.2]);
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
    });

    test('semantic cache hit as a string', async () => {
        const { deps } = makeDeps();
        deps.vectorService.getSemanticCachedResponse.mockResolvedValue('just text');
        expect((await runAutoReply(deps, msg('hello'))).aiResult.reply).toBe('just text');
    });

    test('dynamic maths ("2 kg") skips the semantic cache; the model answers without an embedding', async () => {
        const { deps } = makeDeps();
        await runAutoReply(deps, msg('I want 2 kg hilsa'));
        expect(deps.vectorService.generateEmbedding).not.toHaveBeenCalled();
        expect(deps.vectorService.getUnifiedContextWithEmb).toHaveBeenCalledWith('I want 2 kg hilsa', FROM, null);
        expect(deps.vectorService.setSemanticCachedResponse).not.toHaveBeenCalled(); // not a static FAQ
    });

    test('a semantic cache error falls through to the model', async () => {
        const { deps } = makeDeps();
        deps.vectorService.generateEmbedding.mockRejectedValue(new Error('embedding down'));
        expect((await runAutoReply(deps, msg('hello'))).status).toBe('queued');
        expect(deps.aiService.generateAutoReply).toHaveBeenCalled();
    });
});

describe('model reply', () => {
    test('static FAQ: context + history go to the model, the answer is cached and queued after a human-like delay', async () => {
        const { deps, calls } = makeDeps();
        const out = await runAutoReply(deps, msg('price of hilsa?'));
        expect(deps.aiService.generateAutoReply).toHaveBeenCalledWith({
            context: 'catalog context', history: 'history...', userMessage: 'price of hilsa?', businessName: 'Fresh Flow', customerNumber: FROM,
        });
        expect(deps.vectorService.setSemanticCachedResponse).toHaveBeenCalledWith('price of hilsa?', 'GENERAL', { reply: 'ইলিশ আজ ১২০০ টাকা কেজি।' }, 'default', { version: 'v7' });
        expect(out.delayMs).toBe(800 + 5 * 80); // 5 words
        expect(calls.timers[0].ms).toBe(out.delayMs);
        expect(calls.queued).toEqual([]); // only after the delay
        await flushTimers(calls);
        expect(calls.queued[0][1]).toBe('ইলিশ আজ ১২০০ টাকা কেজি।');
        // auto summary refreshed in the background, staff notified of the new summary
        expect(deps.chatAi.autoSummarizeIfDue).toHaveBeenCalledWith(NUMBER, expect.any(Function));
        expect(calls.chatEmits).toContainEqual(['conversation_summary_updated', { chat_key: NUMBER, at: '2026-12-02T10:00:00Z', source: 'auto' }]);
    });

    test('the delay is capped at 3 s; detected intent is used for the cache', async () => {
        const { deps } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'word '.repeat(60).trim(), detected_intent: 'PRICE' });
        const out = await runAutoReply(deps, msg('hello'));
        expect(out.delayMs).toBe(3000);
        expect(deps.vectorService.setSemanticCachedResponse.mock.calls[0][1]).toBe('PRICE');
    });

    test('intent from intel is used for the cache; a cache save error is only logged', async () => {
        const { deps } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'ok', intel: { detected_intent: 'HOURS' } });
        deps.vectorService.setSemanticCachedResponse.mockRejectedValue(new Error('vector down'));
        expect((await runAutoReply(deps, msg('hello'))).status).toBe('queued');
        expect(deps.vectorService.setSemanticCachedResponse.mock.calls[0][1]).toBe('HOURS');
    });

    test('no reply from the model: nothing is queued', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: '' });
        expect((await runAutoReply(deps, msg('hello'))).status).toBe('no-reply');
        expect(calls.timers).toEqual([]);
    });

    test('an outbox error after the delay is only logged', async () => {
        const { deps, calls } = makeDeps({ db: { addOutgoingQueue: jest.fn().mockRejectedValue(new Error('outbox down')) } });
        await runAutoReply(deps, msg('hello'));
        await expect(flushTimers(calls)).resolves.toBeUndefined();
        expect(errSpy).toHaveBeenCalledWith('[AI Hook] Failed to queue message:', 'outbox down');
    });
});

describe('intel', () => {
    test('bargaining raises price sensitivity (capped), engagement and opportunity raise interest', async () => {
        const { deps, calls } = makeDeps();
        const intel = { tags: ['wants discount'], lifecycle_stage: 'opportunity' };
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'ok', intel });
        await runAutoReply(deps, msg('can you give a better price for my weekly order?'));
        expect(deps.db.updateCustomerMetrics).toHaveBeenCalledWith(NUMBER, { interest_score: 65, price_sensitivity_score: 100 });
        expect(calls.emits).toContainEqual(['contact_updated', { number: NUMBER, intel, metrics: { interest_score: 65, price_sensitivity_score: 100 } }]);
    });

    test('a new customer starts from 0; short messages do not raise interest', async () => {
        const { deps } = makeDeps({ db: { getCustomerByNumber: jest.fn().mockResolvedValue(null) } });
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'ok', intel: { tags: ['fresh'] } });
        await runAutoReply(deps, msg('hello'));
        expect(deps.db.updateCustomerMetrics).toHaveBeenCalledWith(NUMBER, { interest_score: 0, price_sensitivity_score: 0 });
    });

    test('an intel error does not stop the reply', async () => {
        const { deps, calls } = makeDeps({ db: { updateCustomerIntel: jest.fn().mockRejectedValue(new Error('crm down')) } });
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'ok', intel: {} });
        expect((await runAutoReply(deps, msg('hello'))).status).toBe('queued');
        expect(calls.timers).toHaveLength(1);
    });
});

describe('PLACE_ORDER becomes an order draft (B-3)', () => {
    const orderResult = (extract) => ({ reply: 'Total 2400 taka', action: 'PLACE_ORDER', intel: { extract, address: 'Mirpur 10' } });

    test('draft created from the extract; the reply is the draft text (never the AI total)', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue(orderResult({ items: [{ name: 'Hilsa', qty: 2 }] }));
        deps.createAiDraft.mockResolvedValue({ order: { id: 7 }, unmatched: [], replayed: false });
        const out = await runAutoReply(deps, msg('I want 2 kg hilsa'));
        expect(deps.createAiDraft).toHaveBeenCalledWith({
            customerNumber: NUMBER, customerName: 'Rahim', address: 'Mirpur 10',
            extract: { items: [{ name: 'Hilsa', qty: 2 }] }, sourceMessageId: 'false_wid_1',
        });
        expect(out.aiResult.reply).toBe('draft #7 received');
        expect(calls.emits).toContainEqual(['order_created', { id: 7 }]);
        await flushTimers(calls);
        expect(calls.queued.map((q) => q[1])).toEqual(['draft #7 received']);
        expect(deps.db.getIntents).not.toHaveBeenCalled(); // no media intent for orders
    });

    test('a replayed draft is not announced again; unmatched items are logged for review', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'x', action: 'PLACE_ORDER', intel: { extract: { name: 'Karim', address: 'Uttara' } } });
        deps.createAiDraft.mockResolvedValue({ order: { id: 8 }, unmatched: ['Shrimp'], replayed: true });
        await runAutoReply(deps, msg('I want 2 kg hilsa', { whatsappId: null }));
        expect(deps.createAiDraft.mock.calls[0][0]).toMatchObject({ customerName: 'Karim', address: 'Uttara', sourceMessageId: 'msg:42' });
        expect(calls.emits.find((e) => e[0] === 'order_created')).toBeUndefined();
        expect(calls.debug.some((m) => m.includes('needs review: Shrimp'))).toBe(true);
    });

    test('no draft (nothing matched): the customer is asked to repeat', async () => {
        const { deps } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue(orderResult({ items: [] }));
        deps.createAiDraft.mockResolvedValue(null);
        expect((await runAutoReply(deps, msg('I want 2 kg hilsa'))).aiResult.reply).toMatch(/ঠিক বুঝতে পারিনি/);
    });

    test('a draft error still answers politely, without a total', async () => {
        const { deps } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue(orderResult({ items: [] }));
        deps.createAiDraft.mockRejectedValue(new Error('catalog down'));
        const reply = (await runAutoReply(deps, msg('I want 2 kg hilsa'))).aiResult.reply;
        expect(reply).toMatch(/অর্ডারের অনুরোধ পেয়েছি/);
        expect(reply).not.toMatch(/2400/);
    });

    test('PLACE_ORDER without an extract is not turned into a draft', async () => {
        const { deps } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'which fish?', action: 'PLACE_ORDER', intel: {} });
        await runAutoReply(deps, msg('I want 2 kg hilsa'));
        expect(deps.createAiDraft).not.toHaveBeenCalled();
    });
});

describe('intent media', () => {
    test('a media intent queues its file before the reply', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'here is our list', action: 'PRICE_LIST' });
        await runAutoReply(deps, msg('send price list'));
        expect(calls.queued[0]).toEqual([`${NUMBER}@c.us`, null, { url: '/uploads/list.jpg', type: 'image/jpeg' }, {}, { customer_number: NUMBER, contactName: 'Rahim', isMedia: true }]);
    });

    test('an unknown intent queues no media; a media queue error is only logged', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'ok', action: 'UNKNOWN' });
        await runAutoReply(deps, msg('hello'));
        expect(calls.queued).toEqual([]);

        const failing = makeDeps({ db: { addOutgoingQueue: jest.fn().mockRejectedValue(new Error('outbox down')) } });
        failing.deps.aiService.generateAutoReply.mockResolvedValue({ reply: 'ok', action: 'PRICE_LIST' });
        expect((await runAutoReply(failing.deps, msg('hello'))).status).toBe('queued');
        expect(errSpy).toHaveBeenCalledWith('[AI Hook] Failed to queue media intent:', 'outbox down');
    });
});

describe('failures go to the AI retry queue', () => {
    test('a model error saves a retry task anchored at the received time', async () => {
        const { deps, calls } = makeDeps();
        deps.aiService.generateAutoReply.mockRejectedValue(new Error('quota exceeded'));
        expect(await runAutoReply(deps, msg('hello'))).toEqual({ status: 'retry', error: 'quota exceeded' });
        expect(deps.db.addAIRetryTask).toHaveBeenCalledWith(FROM, 'hello', {
            userMessage: 'hello', customerNumber: FROM, notifyName: 'Rahim', receivedAt: '2026-12-02T10:00:00.000Z',
            messageId: 42, whatsappId: 'false_wid_1', mediaPath: null, mediaType: null,
        });
        expect(deps.vectorService.getUnifiedContext).not.toHaveBeenCalled(); // saving the task needs no AI
        expect(calls.timers).toEqual([]);
    });

    test('a retry that fails again is reported to the worker, not queued twice', async () => {
        const { deps } = makeDeps();
        deps.aiService.generateAutoReply.mockRejectedValue(new Error('quota exceeded'));
        expect(await runAutoReply(deps, msg('hello', { isRetry: true }))).toEqual({ status: 'retry', error: 'quota exceeded' });
        expect(deps.db.addAIRetryTask).not.toHaveBeenCalled();
    });

    test('a failing retry queue is logged, never thrown', async () => {
        const { deps } = makeDeps({ db: { addAIRetryTask: jest.fn().mockRejectedValue(new Error('db down')) } });
        deps.aiService.generateAutoReply.mockRejectedValue(new Error('quota exceeded'));
        expect((await runAutoReply(deps, msg('hello'))).status).toBe('retry');
        expect(errSpy).toHaveBeenCalledWith('[AI Hook] CRITICAL: Failed to save retry task:', 'db down');
    });
});

test('normalizeQuery lowercases, drops ?।! and squeezes spaces', () => {
    expect(normalizeQuery('  Price   of Hilsa?! ')).toBe('price of hilsa');
    expect(normalizeQuery('দাম কত।')).toBe('দাম কত');
});

test('default timers are used when none are injected', async () => {
    jest.useFakeTimers();
    try {
        const { deps } = makeDeps();
        delete deps.setTimeout;
        delete deps.setImmediate;
        const out = await runAutoReply(deps, msg('hello'));
        expect(out.status).toBe('queued');
        jest.runAllTimers();
        expect(deps.chatAi.autoSummarizeIfDue).toHaveBeenCalled();
        expect(deps.db.addOutgoingQueue).toHaveBeenCalled();
    } finally {
        jest.useRealTimers();
    }
});

describe('photos and voice notes (understood by the AI before the reply)', () => {
    const voice = { path: '/uploads/v.ogg', type: 'audio/ogg; codecs=opus' };
    const photo = { path: '/uploads/p.jpg', type: 'image/jpeg' };

    test('a voice note without text is transcribed; the transcript is answered, shown to staff, never cached', async () => {
        const { deps, calls } = makeDeps();
        const out = await runAutoReply(deps, msg('', { media: voice }));
        expect(deps.chatAi.transcribe).toHaveBeenCalledWith({ messageId: 42, uploadsDir: '/srv/uploads' });
        expect(calls.chatEmits).toContainEqual(['message_transcribed', { id: 42, number: NUMBER, transcript: 'দুই কেজি ইলিশ দিবেন' }]);
        expect(deps.aiService.generateAutoReply.mock.calls[0][0].userMessage).toBe('দুই কেজি ইলিশ দিবেন');
        expect(out).toMatchObject({ status: 'queued', understoodText: 'দুই কেজি ইলিশ দিবেন' });
        expect(deps.db.getCachedAIResponse).not.toHaveBeenCalled();
        expect(deps.vectorService.getSemanticCachedResponse).not.toHaveBeenCalled();
        expect(deps.vectorService.setSemanticCachedResponse).not.toHaveBeenCalled();
    });

    test('a photo is described; description and caption reach the model', async () => {
        const { deps, calls } = makeDeps();
        await runAutoReply(deps, msg('এই মাছটি কি আছে?', { media: photo }));
        expect(deps.chatAi.describeImage).toHaveBeenCalledWith({ messageId: 42, uploadsDir: '/srv/uploads', caption: 'এই মাছটি কি আছে?' });
        expect(calls.chatEmits).toContainEqual(['message_image_described', { id: 42, number: NUMBER, description: 'সম্ভবত একটি বড় ইলিশ মাছ' }]);
        expect(deps.aiService.generateAutoReply.mock.calls[0][0].userMessage)
            .toBe('[গ্রাহক একটি ছবি পাঠিয়েছেন। ছবিতে: সম্ভবত একটি বড় ইলিশ মাছ]\nএই মাছটি কি আছে?');
        expect(deps.db.getCachedAIResponse).not.toHaveBeenCalled();
    });

    test('an already understood message (cached) is not pushed again', async () => {
        const { deps, calls } = makeDeps();
        deps.chatAi.transcribe.mockResolvedValue({ id: 42, number: NUMBER, transcript: 'আছে?', cached: true });
        await runAutoReply(deps, msg('', { media: voice }));
        expect(calls.chatEmits.find((e) => e[0] === 'message_transcribed')).toBeUndefined();
    });

    test('a handover request said in a voice note still goes to a human', async () => {
        const { deps } = makeDeps();
        deps.chatAi.transcribe.mockResolvedValue({ id: 42, number: NUMBER, transcript: 'মালিকের সাথে কথা বলতে চাই', cached: false });
        expect((await runAutoReply(deps, msg('', { media: voice }))).status).toBe('handover');
        expect(deps.aiService.generateAutoReply).not.toHaveBeenCalled();
    });

    test('unclear audio or a failed photo without text: no reply; with a caption: the caption is answered', async () => {
        const unclear = makeDeps();
        unclear.deps.chatAi.transcribe.mockResolvedValue({ id: 42, number: NUMBER, transcript: '[অস্পষ্ট]', cached: false });
        expect(await runAutoReply(unclear.deps, msg('', { media: voice }))).toEqual({ status: 'media-unreadable', kind: 'audio' });
        expect(unclear.deps.aiService.generateAutoReply).not.toHaveBeenCalled();

        const failed = makeDeps();
        failed.deps.chatAi.describeImage.mockRejectedValue(new Error('The photo file is missing'));
        expect(await runAutoReply(failed.deps, msg(null, { media: photo }))).toEqual({ status: 'media-unreadable', kind: 'image' });
        expect(errSpy).toHaveBeenCalledWith('[AI Hook] Could not understand the image:', 'The photo file is missing');

        const caption = makeDeps();
        caption.deps.chatAi.describeImage.mockRejectedValue(new Error('too large'));
        await runAutoReply(caption.deps, msg('price of hilsa?', { media: photo }));
        expect(caption.deps.aiService.generateAutoReply.mock.calls[0][0].userMessage).toBe('price of hilsa?');
    });

    test('switched off in settings, stickers and videos: media is not understood (as before)', async () => {
        const off = makeDeps({ db: { getSetting: jest.fn(async (k) => (k === 'ai_media_understanding' ? 'false' : null)) } });
        expect((await runAutoReply(off.deps, msg('', { media: voice }))).status).toBe('media-unreadable');
        expect(off.deps.chatAi.transcribe).not.toHaveBeenCalled();

        const sticker = makeDeps();
        expect((await runAutoReply(sticker.deps, msg('', { media: { path: '/uploads/s.webp', type: 'image/webp' } }))).status).toBe('off');
        const video = makeDeps();
        expect((await runAutoReply(video.deps, msg('', { media: { path: '/uploads/v.mp4', type: 'video/mp4' } }))).status).toBe('off');
        expect(video.deps.chatAi.describeImage).not.toHaveBeenCalled();

        const unreadableSetting = makeDeps({ db: { getSetting: jest.fn().mockRejectedValue(new Error('db')) } });
        expect((await runAutoReply(unreadableSetting.deps, msg('', { media: voice }))).status).toBe('queued');
    });

    test('a group photo is never answered', async () => {
        const { deps } = makeDeps();
        expect((await runAutoReply(deps, msg('', { media: photo, from: '120363400000000777@g.us' }))).status).toBe('off');
        expect(deps.chatAi.describeImage).not.toHaveBeenCalled();
    });
});
