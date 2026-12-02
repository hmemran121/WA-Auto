/**
 * WhatsApp sources settings (groups / status / channels / broadcast).
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { getWaStatus } = require('../socket/hub-state');

module.exports = function register(app, ctx) {
    const { emitToService, io, sourceRefreshWaiters, waSources, } = ctx;

    // --- WhatsApp sources settings (groups / status / channels / broadcast) ---
    app.get('/api/wa-sources', async (req, res) => {
        try {
            res.json({ success: true, policy: await waSources.loadPolicy(), sources: await waSources.listSources() });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.put('/api/wa-sources/policy', async (req, res) => {
        try {
            const policy = await waSources.setPolicy(req.body || {});
            await waSources.pushPolicy({ emit: (ev, payload) => emitToService(io, ev, payload) });
            io.emit('wa_sources_changed');
            res.json({ success: true, policy });
        } catch (e) { res.status(e.status || 500).json({ success: false, error: e.message }); }
    });

    app.patch('/api/wa-sources/:jid', async (req, res) => {
        try {
            const { enabled, download_media } = req.body || {};
            const source = await waSources.setSource(req.params.jid, { enabled, downloadMedia: download_media }, req.user?.userId);
            await waSources.pushPolicy({ emit: (ev, payload) => emitToService(io, ev, payload) });
            io.emit('wa_sources_changed');
            res.json({ success: true, source });
        } catch (e) { res.status(e.status || 500).json({ success: false, error: e.message }); }
    });

    // Ask the worker for the current list of groups/channels (waits up to 10 s for the answer)
    app.post('/api/wa-sources/refresh', async (req, res) => {
        try {
            if (getWaStatus().state !== 'ready') return res.status(503).json({ success: false, error: 'WhatsApp is not connected.' });
            await new Promise((resolve) => {
                const timer = setTimeout(resolve, 10000);
                sourceRefreshWaiters.add(() => { clearTimeout(timer); resolve(); });
                emitToService(io, 'service_list_sources', {});
            });
            res.json({ success: true, sources: await waSources.listSources() });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });
};
