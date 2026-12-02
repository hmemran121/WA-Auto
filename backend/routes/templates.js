/**
 * Template management and the legacy send API.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { getWaStatus } = require('../socket/hub-state');

module.exports = function register(app, ctx) {
    const { db, emitToService, io, phoneFormatter, } = ctx;

    // Original template management APIs below...
    app.get('/api/templates', async (req, res) => {
        try {
            res.json(await db.getTemplates());
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.get('/api/templates/:id', async (req, res) => {
        try {
            const template = await db.getTemplateById(req.params.id);
            if (!template) return res.status(404).json({ success: false, error: 'Template not found' });
            res.json({ success: true, template });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.post('/api/templates', async (req, res) => {
        const { title, content, category, media_path, media_type, attachments } = req.body;
        if (!title || !content) return res.status(400).json({ error: 'Title and Content are required' });
        try {
            const result = await db.addTemplate(title, content, category, media_path, media_type, attachments);
            // SIS: Protect assets
            if (media_path) await db.markAssetProtected(media_path, true);
            if (attachments && Array.isArray(attachments)) {
                for (const att of attachments) if (att.url) await db.markAssetProtected(att.url, true);
            }
            io.emit('templates_updated');
            res.json({ success: true, id: result.id });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.put('/api/templates/:id', async (req, res) => {
        const { title, content, category, media_path, media_type, attachments } = req.body;
        if (!title || !content) return res.status(400).json({ error: 'Title and Content are required' });
        try {
            await db.updateTemplate(req.params.id, title, content, category, media_path, media_type, attachments);
            // SIS: Protect new assets
            if (media_path) await db.markAssetProtected(media_path, true);
            if (attachments && Array.isArray(attachments)) {
                for (const att of attachments) if (att.url) await db.markAssetProtected(att.url, true);
            }
            io.emit('templates_updated');
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });


    app.delete('/api/templates/:id', async (req, res) => {
        try {
            await db.deleteTemplate(req.params.id);
            io.emit('templates_updated');
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/templates/:id/record-usage', async (req, res) => {
        try {
            await db.incrementTemplateUsage(req.params.id);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.put('/api/templates/:id/pin', async (req, res) => {
        try {
            const { is_pinned } = req.body;
            await db.toggleTemplatePin(req.params.id, is_pinned);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    /* Bot Rules APIs removed */

    // Unified Send API (Legacy or External Support)
    app.post(['/api/send-message', '/send-message'], async (req, res) => {
        let { number, message } = req.body;
        const cleanNumber = phoneFormatter.formatNumber(number);
        if (!cleanNumber || !message) return res.status(400).json({ error: 'Number and message required' });

        // Check service state
        if (getWaStatus().state !== 'ready') return res.status(503).json({ error: 'WhatsApp service not ready' });

        // Emulate socket call to service
        emitToService(io, 'service_send_message', {
            chatId: `${cleanNumber}@c.us`, text: message, to: cleanNumber, sentVia: 'system'
        });
        res.json({ success: true, note: 'Message queued to service' });
    });
};
