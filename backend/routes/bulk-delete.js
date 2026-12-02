/**
 * Smart bulk delete of campaign messages.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { cancelledProcesses, chatActions, db, emitToChat, io,
        requestWhatsAppDelete, } = ctx;

    // ─── Smart Bulk Delete APIs ───────────────────────────────────────────────────

    /**
     * POST /api/messages/delete-candidates/preview
     * Returns the list of messages that would be deleted based on filters.
     * Body: { templateIds: number[], statusFilter: string, numbers?: string[] }
     */
    app.post('/api/messages/delete-candidates/preview', async (req, res) => {
        const { templateIds, statusFilter = 'all', numbers = [] } = req.body;
        if (!templateIds || !Array.isArray(templateIds) || templateIds.length === 0) {
            return res.status(400).json({ error: 'templateIds array is required' });
        }
        try {
            const candidates = await db.getDeleteCandidates(templateIds, statusFilter, numbers);
            res.json({ success: true, count: candidates.length, candidates });
        } catch (err) {
            console.error('[Hub] Smart Delete Preview error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * POST /api/messages/bulk-delete
     * Bulk delete messages from WhatsApp by their whatsapp_ids.
     * Body: { whatsappIds: string[] }
     * Uses ProcessModal on frontend via socket events.
     */
    app.post('/api/messages/bulk-delete', async (req, res) => {
        const { whatsappIds } = req.body;
        if (!whatsappIds || !Array.isArray(whatsappIds) || whatsappIds.length === 0) {
            return res.status(400).json({ error: 'whatsappIds array is required' });
        }

        const processId = `bulk_delete_msgs_${Date.now()}`;
        cancelledProcesses.delete(processId);

        // Respond immediately so frontend can show the process modal
        res.json({ success: true, message: 'Bulk delete started', total: whatsappIds.length, id: processId });

        io.emit('process_start', { id: processId, title: 'Smart Bulk Delete', total: whatsappIds.length });

        const DELAY_MS = 1500; // 1.5s per message — prevents WhatsApp ban
        let deletedCount = 0;
        let failedCount = 0;

        const processBulkDelete = async () => {
            for (let i = 0; i < whatsappIds.length; i++) {
                if (cancelledProcesses.has(processId)) {
                    cancelledProcesses.delete(processId);
                    io.emit('process_end', { status: 'failed', message: 'Bulk deletion cancelled by user.' });
                    return;
                }
                const whatsappId = whatsappIds[i];

                try {
                    const result = await requestWhatsAppDelete(whatsappId, 10000);

                    if (result.success) {
                        const archived = await chatActions.archiveDeleteByWhatsappId(whatsappId, { reason: 'bulk_delete', userId: req.user?.userId });
                        deletedCount++;
                        io.emit('process_update', {
                            message: `Deleted ${deletedCount}/${whatsappIds.length} messages 🗑️`,
                            type: 'success',
                            current: i + 1
                        });
                        // Notify all clients to remove the message from UI
                        emitToChat(io, 'message_deleted', { id: archived ? archived.message_id : null, whatsappId });
                    } else {
                        failedCount++;
                        io.emit('process_update', {
                            message: `Failed: ${whatsappId.slice(-6)} — ${result.error || 'Unknown error'}`,
                            type: 'error',
                            current: i + 1
                        });
                    }
                } catch (err) {
                    failedCount++;
                    console.error(`[Hub] Bulk delete error for ${whatsappId}:`, err.message);
                    io.emit('process_update', {
                        message: `Error on message ${i + 1}: ${err.message}`,
                        type: 'error',
                        current: i + 1
                    });
                }

                // Rate-limit delay between messages to prevent WhatsApp ban
                if (i < whatsappIds.length - 1) {
                    await new Promise(resolve => setTimeout(resolve, DELAY_MS));
                }
            }

            const statusMsg = failedCount === 0
                ? `✅ Successfully deleted ${deletedCount} messages.`
                : `Deleted ${deletedCount}, Failed ${failedCount} messages.`;

            io.emit('process_end', {
                status: failedCount === 0 ? 'completed' : 'failed',
                message: statusMsg
            });
        };

        processBulkDelete();
    });

    /**
     * POST /api/messages/template-send-groups
     * Returns recipients grouped by template + send_date.
     * Used to power the "Campaign Date Chooser" popup + recipient checkboxes.
     * Body: { templateIds: number[] }
     */
    app.post('/api/messages/template-send-groups', async (req, res) => {
        const { templateIds } = req.body;
        if (!templateIds || !Array.isArray(templateIds) || templateIds.length === 0) {
            return res.status(400).json({ error: 'templateIds array is required' });
        }
        try {
            const groups = await db.getTemplateSendGroups(templateIds);
            res.json({ success: true, groups });
        } catch (err) {
            console.error('[Hub] template-send-groups error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });
};
