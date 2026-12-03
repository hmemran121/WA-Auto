/**
 * Send blocklist API (2026-12-03): numbers campaigns skip (opted out, not on WhatsApp, added by staff).
 */
'use strict';

const blocklist = require('../core/repositories/send-blocklist');

module.exports = function register(app, ctx) {
    const { phoneFormatter } = ctx;

    app.get('/api/send-blocklist', async (req, res) => {
        try {
            const { reason, limit, offset } = req.query || {};
            const [items, counts] = await Promise.all([blocklist.list({ reason, limit, offset }), blocklist.counts()]);
            res.json({ success: true, items, counts });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/send-blocklist', async (req, res) => {
        try {
            const phone = phoneFormatter.formatNumber((req.body || {}).phone);
            if (!phone) return res.status(400).json({ success: false, error: 'A valid phone number is required' });
            const note = (req.body || {}).note || `Added by ${req.user?.name || req.user?.email || 'staff'}`;
            res.json({ success: true, item: await blocklist.add(phone, 'manual', note) });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.delete('/api/send-blocklist/:phone', async (req, res) => {
        try {
            const removed = await blocklist.remove(phoneFormatter.formatNumber(req.params.phone) || req.params.phone);
            if (!removed) return res.status(404).json({ success: false, error: 'Number is not on the blocklist' });
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });
};
