/**
 * Analytics APIs.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { db, } = ctx;

    // --- Analytics APIs ---
    app.get('/api/analytics/templates', async (req, res) => {
        try {
            const { id, startDate, endDate } = req.query;
            const stats = await db.getTemplateAnalytics(id, startDate, endDate);
            res.json(stats);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.get('/api/analytics/templates/:id/details', async (req, res) => {
        try {
            const details = await db.getTemplateInteractionDetails(req.params.id);
            res.json(details);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.get('/api/analytics/peak-hours', async (req, res) => {
        try {
            const { id, startDate, endDate } = req.query;
            const stats = await db.getPeakHourAnalytics(id, startDate, endDate);
            res.json(stats);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
};
