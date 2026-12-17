// Regression (2026-12-17): after a price change the AI kept quoting the old price: saved answers were only
// dropped when stock changed (up to 1 hour), and the in-memory product index was up to 5 minutes old or more.
const db = require('../../db');
const vectorService = require('../../vector-service');
const { runAutoReply } = require('../../core/messaging/auto-reply');
const { testQuery } = require('../helpers/test-db');

const NAME = 'মূল্যমাছ টেস্ট';
const ASK = 'মূল্যমাছ দাম কত?';
const setPrice = (price) => testQuery('UPDATE intelligent_product_catalog SET price = $2 WHERE name = $1', [NAME, price]);
const cleanup = async () => {
    await testQuery('DELETE FROM intelligent_product_catalog WHERE name = $1', [NAME]);
    await testQuery('DELETE FROM ai_response_cache WHERE pure_query = $1', [ASK]);
    await testQuery("DELETE FROM product_categories WHERE name = 'মূল্যমাছ শ্রেণি'");
    await testQuery("DELETE FROM knowledge_documents WHERE title = 'মূল্যমাছ নিয়ম'");
};
beforeEach(async () => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(vectorService, 'generateEmbedding').mockResolvedValue([]);
    await cleanup();
    await testQuery("INSERT INTO intelligent_product_catalog (name, price, stock_quantity) VALUES ($1, '100', 5)", [NAME]);
});
afterEach(async () => { jest.restoreAllMocks(); await cleanup(); });

const changesVersion = async (sql, params) => {
    const before = await db.getCatalogVersionHash();
    await testQuery(sql, params);
    const after = await db.getCatalogVersionHash();
    return after !== before;
};

test('the version changes with everything an answer is built from', async () => {
    const product = (set) => [`UPDATE intelligent_product_catalog SET ${set} WHERE name = $1`, [NAME]];
    for (const set of ["price = '120'", "sale_price = '110'", 'stock_status = 0', 'stock_quantity = 4', "description = 'new'",
        `variants = '{"items":[{"name":"1 kg","price":"90"}]}'`]) {
        expect([set, await changesVersion(...product(set))]).toEqual([set, true]);
    }
    expect(await changesVersion("INSERT INTO product_categories (name, shipping_inside) VALUES ('মূল্যমাছ শ্রেণি', '60')")).toBe(true);
    expect(await changesVersion("UPDATE product_categories SET shipping_inside = '80' WHERE name = 'মূল্যমাছ শ্রেণি'")).toBe(true);
    expect(await changesVersion("INSERT INTO knowledge_documents (title, content) VALUES ('মূল্যমাছ নিয়ম', 'a')")).toBe(true);
    expect(await changesVersion("UPDATE knowledge_documents SET content = 'b' WHERE title = 'মূল্যমাছ নিয়ম'")).toBe(true);
    const pin = "(SELECT id FROM knowledge_documents WHERE title = 'মূল্যমাছ নিয়ম')";
    expect(await changesVersion(`INSERT INTO knowledge_pins (knowledge_id, item_id, item_type) VALUES (${pin}, 1, 'product')`)).toBe(true);
    await testQuery(`DELETE FROM knowledge_pins WHERE knowledge_id = ${pin}`);
});

test('bookkeeping does not change it: embeddings, use counters', async () => {
    await testQuery("INSERT INTO knowledge_documents (title, content) VALUES ('মূল্যমাছ নিয়ম', 'a')");
    expect(await changesVersion("UPDATE intelligent_product_catalog SET embedding = '[0.1,0.2,0.3]', updated_at = now() WHERE name = $1", [NAME])).toBe(false);
    expect(await changesVersion("UPDATE knowledge_documents SET usage_count = 7, last_used_at = now(), embedding = '[0.1,0.2]' WHERE title = 'মূল্যমাছ নিয়ম'")).toBe(false);
});

test('the AI context has the new price at once', async () => {
    expect(await vectorService.getUnifiedContextWithEmb(ASK, null, [])).toContain('BASE_PRICE: 100');
    await setPrice('175');
    const context = await vectorService.getUnifiedContextWithEmb(ASK, null, []);
    expect(context).toContain('BASE_PRICE: 175');
    expect(context).not.toContain('BASE_PRICE: 100');
});

test('an unreadable version keeps the index in use instead of rebuilding it every time', async () => {
    await vectorService.getIndex();
    const build = jest.spyOn(vectorService, 'buildIndex');
    jest.spyOn(db, 'getCatalogVersionHash').mockResolvedValue('v1_default');
    await vectorService.getIndex();
    expect(build).not.toHaveBeenCalled();
});

describe('whole reply', () => {
    const sent = [];
    const ask = async (number, model) => {
        const later = [];
        await runAutoReply({
            vectorService, aiService: { generateAutoReply: model }, chatAi: { autoSummarizeIfDue: () => {} },
            emitToChat: () => {}, io: { emit: () => {} }, webPush: { notify: async () => {} }, debugLog: () => {},
            phoneFormatter: { formatNumber: (n) => n }, setTimeout: (fn) => { later.push(fn()); }, setImmediate: () => {},
            db: {
                getBusinessProfile: async () => ({ ai_auto_reply_enabled: 'true' }), getCustomerAIStatus: async () => ({ ai_paused: 0 }),
                getCachedAIResponse: async () => null, getSetting: async () => null, getCustomerByNumber: async () => null,
                getEnhancedConversationContext: async () => ({ fullContext: '', currentSummary: '', rawCount: 1 }),
                updateCustomerIntel: async () => {}, updateCustomerMetrics: async () => {}, addOutgoingQueue: async (_, text) => { sent.push(text); },
            },
        }, { from: number, cleanFrom: number, text: ASK, notifyName: 'N', whatsappId: `w${number}`, savedMsgId: 1, timestamp: new Date().toISOString() });
        await Promise.all(later);
        return sent[sent.length - 1];
    };
    /** A model that quotes the price it was given. */
    const quote = async ({ context }) => ({ reply: `দাম ${context.match(/BASE_PRICE: (\d+)/)[1]} টাকা`, handover: false, action: null });

    test('same price: one model call; after a price change: the new price', async () => {
        const model = jest.fn(quote);
        expect(await ask('8801711000001', model)).toBe('দাম 100 টাকা');
        expect(await ask('8801711000002', model)).toBe('দাম 100 টাকা');
        expect(model).toHaveBeenCalledTimes(1);
        await setPrice('175');
        expect(await ask('8801711000003', model)).toBe('দাম 175 টাকা');
    });

    test('a price changed while the model is writing: that answer is not reused', async () => {
        await ask('8801711000001', async (input) => { await setPrice('175'); return quote(input); });
        expect(await ask('8801711000002', quote)).toBe('দাম 175 টাকা');
    });
});
