/**
 * Intelligence evolution APIs (simulator, intents).
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { aiService, db, vectorService, } = ctx;

    // --- Intelligence Evolution APIs ---
    app.post('/api/ai-brain/simulate', async (req, res) => {
        try {
            const { text, number } = req.body;
            const profile = await db.getBusinessProfile();
            const history = await db.getConversationContext(number || 'tester', 5);
        
            // Detailed Trace
            const contextStr = await vectorService.getUnifiedContext(text, number);
            const aiResult = await aiService.generateAutoReply({
                context: contextStr,
                history: history,
                userMessage: text,
                businessName: profile.company_name
            });

            res.json({
                success: true,
                query: text,
                response: aiResult.reply,
                handover: aiResult.handover,
                action: aiResult.action,
                context: contextStr,
                history: history
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/intelligent-intents', async (req, res) => {
        try {
            const intents = await db.getIntents();
            res.json({ success: true, intents });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/intelligent-intents', async (req, res) => {
        try {
            const result = await db.addIntent(req.body);
            res.json({ success: true, id: result.id });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/intelligent-intents/:id', async (req, res) => {
        try {
            await db.deleteIntent(req.params.id);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });
};
