/**
 * AI template and content refinement.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { getWaStatus } = require('../socket/hub-state');

module.exports = function register(app, ctx) {
    const { aiService, cancelledProcesses, chatActions, db, emitToChat,
        io, requestWhatsAppDelete, } = ctx;

    // --- AI Template & Content Refinement ---
    app.post('/api/ai/generate', async (req, res) => {
        const { prompt, category, useSpintax } = req.body;
        if (!prompt) return res.status(400).json({ error: 'Prompt is required' });

        try {
            const content = await aiService.generateTemplate(prompt, category, useSpintax);
            res.json({ success: true, content });
        } catch (err) {
            console.error('[Hub] AI error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * Offer brief: turn a rough campaign idea into a short, structured brief (hook / offer / price /
     * urgency / CTA) the user pastes into the AI campaign form. Guarded by the ai.brain wildcard.
     */
    app.post('/api/ai/offer-brief', async (req, res) => {
        const { brief, product, audience } = req.body || {};
        if (!brief || !String(brief).trim()) return res.status(400).json({ success: false, error: 'brief is required' });
        try {
            const content = await aiService.generateOfferBrief({ brief, product, audience });
            res.json({ success: true, content });
        } catch (err) {
            console.error('[Hub] AI offer brief error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/ai-brain/knowledge/tune', async (req, res) => {
        const { text } = req.body;
        if (!text) return res.status(400).json({ error: 'Text is required' });

        try {
            const refined = await aiService.tuneKnowledge(text);
            res.json({ success: true, refined });
        } catch (err) {
            console.error('[Hub] AI Knowledge Tune error:', err);
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/contacts/bulk-delete', async (req, res) => {
        const { contactIds } = req.body;
        if (!contactIds || !Array.isArray(contactIds)) return res.status(400).json({ error: 'Contact IDs required' });

        const processId = `delete_contacts_${Date.now()}`;
        cancelledProcesses.delete(processId);
        res.json({ success: true, message: 'Bulk delete started', id: processId });

        // Start process modal
        io.emit('process_start', { id: processId, title: 'Deleting Contacts', total: contactIds.length });

        const BATCH_SIZE = 250; // SQLite Transaction Batch
        const UPDATE_INTERVAL = 10; // Progress UI Interval
        let totalDeleted = 0;

        const processBulk = async () => {
            for (let i = 0; i < contactIds.length; i += BATCH_SIZE) {
                if (cancelledProcesses.has(processId)) {
                    cancelledProcesses.delete(processId);
                    io.emit('process_end', { status: 'failed', message: 'Deletion cancelled by user.' });
                    return;
                }
                const batch = contactIds.slice(i, i + BATCH_SIZE);
                try {
                    // Perform deletion in transactional batches for speed
                    const result = await db.bulkDeleteCustomers(batch);

                    // Detailed progress updates for UI (Hybrid feel)
                    for (let j = 0; j < batch.length; j++) {
                        totalDeleted++;
                        if (totalDeleted % UPDATE_INTERVAL === 0 || totalDeleted === contactIds.length) {
                            io.emit('process_update', {
                                message: `Deleting: ${totalDeleted}/${contactIds.length} 🗑️`,
                                type: 'success',
                                current: totalDeleted
                            });
                        }
                    }
                } catch (err) {
                    console.error(`[Hub] Batch delete error at index ${i}:`, err);
                    io.emit('process_update', {
                        message: `Error in batch deletion: ${err.message}`,
                        type: 'error',
                        current: totalDeleted
                    });
                }
            }

            io.emit('process_end', {
                status: 'completed',
                message: `Successfully deleted ${totalDeleted} contacts using Hybrid-Dynamic engine.`
            });

            // Notify frontend to refresh
            io.emit('sync_status', { type: 'contacts', success: true, count: totalDeleted });
        };

        processBulk();
    });

    app.delete('/api/contacts/:id', async (req, res) => {
        try {
            await db.deleteCustomer(req.params.id);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/messages/:id', async (req, res) => {
        const { id } = req.params;
        try {
            const message = await db.getMessageById(id);
            if (!message) return res.status(404).json({ success: false, error: 'Message not found' });

            // A send that failed never reached WhatsApp: remove it here only
            if (!message.whatsapp_id && message.status === 'failed') {
                await chatActions.archiveDeleteById(message.id, { userId: req.user?.userId });
                emitToChat(io, 'message_deleted', { id: message.id, whatsappId: null });
                return res.json({ success: true, message: 'Failed message removed' });
            }
            if (!message.whatsapp_id || !/^(true|false)_/.test(message.whatsapp_id)) {
                return res.status(400).json({ success: false, error: 'This message has no complete WhatsApp id, so it cannot be deleted on WhatsApp.' });
            }
            if (getWaStatus().state !== 'ready') return res.status(503).json({ success: false, error: 'WhatsApp is not connected.' });

            const result = await requestWhatsAppDelete(message.whatsapp_id);
            if (!result.success) {
                return res.status(422).json({ success: false, error: result.error || 'WhatsApp did not delete the message.' });
            }
            await chatActions.archiveDeleteById(message.id, { userId: req.user?.userId });
            emitToChat(io, 'message_deleted', { id: message.id, whatsappId: message.whatsapp_id });
            res.json({ success: true, message: 'Message deleted for everyone' });
        } catch (err) {
            console.error('[Hub] Message delete error:', err.message);
            res.status(500).json({ success: false, error: err.message });
        }
    });
};
