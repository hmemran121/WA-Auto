/**
 * AI auto-reply and hand-over control.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { aiService, db, } = ctx;

    // --- AI & Handover Control Endpoints ---
    app.post('/api/customers/toggle-ai', async (req, res) => {
        const { number, ai_paused, handover_requested } = req.body;
        try {
            await db.updateCustomerAIStatusByNumber(number, { ai_paused, handover_requested });
            res.json({ success: true });
        } catch (err) {
            console.error('Error toggling customer AI:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/customers/ai-status/:number', async (req, res) => {
        try {
            const status = await db.getCustomerAIStatus(req.params.number);
            res.json({ success: true, status });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/ai-brain/analytics', async (req, res) => {
        try {
            const stats = await db.getAIAnalytics();
            res.json({ success: true, stats });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/ai-brain/intelligence-stats', async (req, res) => {
        try {
            const stats = await db.getIntelligenceStats();
            // Include very recent AI logs for the heartbeat feed
            const recentLogs = await db.getAILogs(5, 0);
            res.json({ success: true, stats, heartbeat: recentLogs.logs });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/ai-brain/executive-brief', async (req, res) => {
        try {
            const stats = await db.getIntelligenceStats();
            const brief = await aiService.generateIntelligenceBrief(stats);
            res.json({ success: true, brief });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/ai-brain/logs', async (req, res) => {
        const limit = parseInt(req.query.limit) || 50;
        const offset = parseInt(req.query.offset) || 0;
        try {
            const result = await db.getAILogs(limit, offset);
            res.json({ success: true, ...result });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/ai-brain/intent-analytics', async (req, res) => {
        try {
            const analytics = await db.getAIIntentAnalytics();
            res.json({ success: true, analytics });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });
};
