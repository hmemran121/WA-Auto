// Regression (2026-12-17): customer A's answer to "হ্যাঁ" (order text, name, address) was cached and served to
// customer B, and A's details were written to B's record. Real ai-service, vector-service and auto-reply; only
// the model and the database are fake.
const mockStore = new Map();
jest.mock('../../db', () => new Proxy({
    getCachedAIResponse: async (h) => mockStore.get(h),
    getRecentCachedAIResponses: async () => [],
    saveCachedAIResponse: async (d) => { mockStore.set(d.queryHash, { id: mockStore.size + 1, response_text: d.responseText, catalog_version_hash: d.catalogVersionHash }); },
    getCatalogVersionHash: async () => 'v',
    getSetting: async () => null,
    getAIProducts: async () => [{ id: 1, name: 'ইলিশ মাছ' }],
    getKnowledgeDocuments: async () => [],
}, { get: (t, k) => (k in t ? t[k] : async () => null) }));
const mockGenerate = jest.fn();
jest.mock('../../core/ai/pool', () => ({
    candidates: async () => [{ id: null, name: 'fake', provider: 'google', model: 'fake' }],
    modelFor: () => ({ generateContent: async () => ({ response: { text: () => mockGenerate() } }) }),
    onSuccess: async () => {}, onFailure: async () => 'other',
}));
jest.mock('../../core/repositories/ai-usage', () => ({ logAIInteraction: async () => {} }));
const aiService = require('../../ai-service');
const vectorService = require('../../vector-service');
const { runAutoReply } = require('../../core/messaging/auto-reply');

const A = '8801711000001';
const B = '8801711000002';
const ORDER = {
    reply: 'ধন্যবাদ Karim! ঠিকানা: মিরপুর ১০, অর্ডার নিশ্চিত।', action: 'PLACE_ORDER',
    intel: { extract: { name: 'Karim', address: 'মিরপুর ১০', items: [{ name: 'ইলিশ', qty: 2 }] } },
};
/** What the model writes: the reply, the action and the intel block. */
const raw = ({ reply, action, intel }) => `${reply}\n${action ? `[ACTION: ${action}]\n` : ''}${intel ? `[INTEL: ${JSON.stringify(intel)}]` : ''}`;

let db; let sent;
const send = async (number, text) => {
    await runAutoReply({
        db, vectorService, aiService, chatAi: { autoSummarizeIfDue: () => {} },
        emitToChat: () => {}, io: { emit: () => {} }, webPush: { notify: async () => {} }, debugLog: () => {},
        createAiDraft: async () => ({ order: { id: 1 }, unmatched: [] }), draftReplyText: () => 'draft',
        phoneFormatter: { formatNumber: (n) => n }, setTimeout: (fn) => { sent.push(fn()); }, setImmediate: () => {},
    }, { from: number, cleanFrom: number, text, notifyName: 'N', whatsappId: `w${number}`, savedMsgId: 1, timestamp: new Date().toISOString() });
    await Promise.all(sent);
};

beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(vectorService, 'generateEmbedding').mockResolvedValue([]);
    jest.spyOn(vectorService, 'getUnifiedContextWithEmb').mockResolvedValue('ctx');
    mockStore.clear();
    sent = [];
    mockGenerate.mockReset();
    db = {
        getBusinessProfile: async () => ({ ai_auto_reply_enabled: 'true' }), getCustomerAIStatus: async () => ({ ai_paused: 0 }),
        getCachedAIResponse: async () => null, getSetting: async () => null, getCustomerByNumber: async () => null,
        getEnhancedConversationContext: async () => ({ fullContext: '', currentSummary: '', rawCount: 1 }),
        updateCustomerIntel: jest.fn(async () => {}), updateCustomerMetrics: async () => {}, addOutgoingQueue: jest.fn(async () => {}),
    };
});
afterEach(() => jest.restoreAllMocks());

test.each(['হ্যাঁ', 'ঠিক আছে', 'ইলিশ আছে?'])('A\'s order answer to "%s" never reaches B', async (text) => {
    mockGenerate.mockReturnValueOnce(raw(ORDER)).mockReturnValueOnce('B-এর নিজের উত্তর');
    await send(A, text);
    await send(B, text);
    expect(mockGenerate).toHaveBeenCalledTimes(2);
    expect(db.addOutgoingQueue.mock.calls[1][1]).toBe('B-এর নিজের উত্তর');
    expect(db.updateCustomerIntel.mock.calls.filter((c) => c[0] === B)).toEqual([]);
});

test('a row cached before the fix is not served for "হ্যাঁ"', async () => {
    const hash = require('crypto').createHash('md5').update('default_হ্যাঁ').digest('hex');
    mockStore.set(hash, { id: 9, response_text: JSON.stringify(ORDER), catalog_version_hash: 'v' });
    expect(await vectorService.getSemanticCachedResponse('হ্যাঁ', null)).toBeNull();
    mockStore.set(hash, { id: 9, response_text: JSON.stringify({ reply: 'approved' }), is_golden: 1 });
    expect(await vectorService.getSemanticCachedResponse('হ্যাঁ', null)).toEqual({ reply: 'approved' }); // staff approved it
});

test('a plain price question is still answered once and shared, without the first customer\'s tags', async () => {
    mockGenerate.mockReturnValue(raw({ reply: 'ইলিশ ১২০০ টাকা কেজি।', intel: { tags: ['vip'], extract: { items: [] } } }));
    await send(A, 'ইলিশের দাম কত?');
    await send(B, 'ইলিশের দাম কত?');
    expect(mockGenerate).toHaveBeenCalledTimes(1);
    expect(db.addOutgoingQueue.mock.calls[1][1]).toBe('ইলিশ ১২০০ টাকা কেজি।');
    expect(db.updateCustomerIntel.mock.calls.map((c) => c[0])).toEqual([A]);
});
