/**
 * AI semantic cache control (human in the loop).
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { aiService, crypto, db, vectorService, } = ctx;

    // --- HUMAN-IN-THE-LOOP (HITL) AI CACHE CONTROL APIs ---
    app.get('/api/ai/cache-clusters', async (req, res) => {
        try {
            const clusters = await db.getCacheClusters('default');
            res.json({ success: true, clusters });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai/cache-analytics', async (req, res) => {
        try {
            const analytics = await db.getCacheAnalytics('default');
            res.json({ success: true, ...analytics });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.put('/api/ai/cache-clusters/:id', async (req, res) => {
        try {
            const { id } = req.params;
            const { responseText, isGolden, intentKey } = req.body;
            const result = await db.updateCacheResponse(id, responseText, isGolden, intentKey);
            res.json({ success: true, ...result });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai/cache-clusters/reassign', async (req, res) => {
        try {
            const { id, targetIntent } = req.body;
            const result = await db.reassignCacheIntent(id, targetIntent);
            res.json({ success: true, ...result });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.delete('/api/ai/cache-clusters/:id', async (req, res) => {
        try {
            const { id } = req.params;
            const result = await db.deleteCacheItem(id);
            res.json({ success: true, ...result });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai/cache-clusters/add-query', async (req, res) => {
        try {
            const { intentKey, pureQuery, responseText, isGolden } = req.body;
            if (!intentKey || !pureQuery) {
                return res.status(400).json({ success: false, error: 'intentKey and pureQuery are required' });
            }
            await vectorService.setSemanticCachedResponse(
                pureQuery,
                intentKey,
                typeof responseText === 'string' ? JSON.parse(responseText) : (responseText || { reply: 'Default approved answer.' }),
                'default',
                { curated: true }
            );
            if (isGolden) {
                const cleanQuery = pureQuery.toLowerCase().replace(/[^\w\s\u0980-\u09FF]/gi, '').trim();
                const queryHash = crypto.createHash('md5').update(`default_${cleanQuery}`).digest('hex');
                const item = await db.getCachedAIResponse(queryHash);
                if (item) {
                    await db.updateCacheResponse(item.id, item.response_text, 1, intentKey);
                }
            }
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // ── Next-Gen Enterprise Cache Control Studio APIs ──────────────────────────

    // 1. Live Cache Simulator
    app.post('/api/ai/cache-clusters/test-query', async (req, res) => {
        try {
            const { queryText } = req.body;
            if (!queryText) return res.status(400).json({ success: false, error: 'queryText is required' });

            const DYNAMIC_MATH_PATTERN = /(\d+(\.\d+)?\s*(kg|কেজি|gm|g|গ্রাম|পিস|টি|প্যাক|কেজির|টাকা|হিসাব|দাম কত|মোট কত|কত আসবে|কত টাকা|কত দাম|হিসেব|কয় টাকা|কোয়ান্টিটি|পরিমাণ)|হিসাব|ক্যালকুলেট|হিসেব|মোট কত|দাম কত আসবে|ক্যালকুলেশন)/i;
            const hasNumbersWithUnits = /\d+/.test(queryText) && /(কেজি|kg|gm|গ্রাম|টাকা|দাম|পিস|টি|কত)/i.test(queryText);
        
            if (DYNAMIC_MATH_PATTERN.test(queryText) || hasNumbersWithUnits) {
                return res.json({
                    success: true,
                    isMathQuery: true,
                    hit: false,
                    status: 'BYPASS_LIVE_MATH',
                    message: '🛑 Dynamic calculation detected! All math/unit queries BYPASS CACHE for 100% accurate AI calculation.'
                });
            }

            const emb = await vectorService.generateEmbedding(queryText);
            const thresholdStr = await db.getSetting('cache_similarity_threshold');
            const threshold = thresholdStr ? parseFloat(thresholdStr) : 0.95;
            const hit = await vectorService.getSemanticCachedResponse(queryText, null, 'default', emb);

            if (hit) {
                return res.json({
                    success: true,
                    isMathQuery: false,
                    hit: true,
                    status: 'CACHE_HIT',
                    thresholdUsed: threshold,
                    response: hit
                });
            }

            res.json({
                success: true,
                isMathQuery: false,
                hit: false,
                status: 'CACHE_MISS',
                thresholdUsed: threshold,
                message: 'No 95%+ vector match found in cache. Will execute Live AI RAG.'
            });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // 2. AI Auto-Synonym Generator
    app.post('/api/ai/cache-clusters/generate-synonyms', async (req, res) => {
        try {
            const { intentKey, sampleQuery } = req.body;
            const prompt = `Generate 5 natural Bengali customer question phrasings for customer support intent "${intentKey}" based on sample query "${sampleQuery || ''}". Output pure JSON array of strings ONLY: ["q1", "q2", "q3", "q4", "q5"]`;
            const aiService = require('../ai-service');
            const result = await aiService.executeAITask('GENERAL', prompt, 'Respond only with a JSON array.');
            let questions = [];
            try {
                const jsonStr = result.replace(/```json|```/g, '').trim();
                questions = JSON.parse(jsonStr);
            } catch (e) {
                questions = [
                    `${sampleQuery || intentKey} সম্পর্কিত তথ্য দিন`,
                    `এটার নিয়ম কি?`,
                    `ডিটেইলস জানাবেন?`
                ];
            }
            res.json({ success: true, questions });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // 3. Bulk Golden Lock
    app.post('/api/ai/cache-clusters/bulk-golden', async (req, res) => {
        try {
            const { intentKey, isGolden } = req.body;
            if (!intentKey) return res.status(400).json({ success: false, error: 'intentKey required' });
            await db.runQuery('UPDATE ai_response_cache SET is_golden = ? WHERE intent_key = ?', [isGolden ? 1 : 0, intentKey]);
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // 4. Sensitivity Settings
    app.get('/api/ai/cache-settings', async (req, res) => {
        try {
            const threshold = await db.getSetting('cache_similarity_threshold') || '0.95';
            const ttl = await db.getSetting('cache_ttl_mode') || 'PERMANENT';
            res.json({ success: true, threshold: parseFloat(threshold), ttl });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.put('/api/ai/cache-settings', async (req, res) => {
        try {
            const { threshold, ttl } = req.body;
            if (threshold !== undefined) await db.saveSettings({ cache_similarity_threshold: String(threshold) });
            if (ttl !== undefined) await db.saveSettings({ cache_ttl_mode: String(ttl) });
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // 5. Uncached Real Customer Query Feed ("AI Miss-to-Cache Stream")
    app.get('/api/ai/cache-uncached-queries', async (req, res) => {
        try {
            const logs = await db.allQuery(
                `SELECT id, customer_number, query, context, response_text, created_at 
                 FROM ai_logs 
                 WHERE context NOT LIKE '%[SEMANTIC CACHE HIT]%' 
                 ORDER BY id DESC LIMIT 20`
            );
            res.json({ success: true, uncached: logs || [] });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });
};
