'use strict';
/**
 * Socket.io hub handlers: Outgoing messages: dashboard sends, typing, reactions, storage of sent messages, ACKs, send results (one merged handler), delete / media answers.
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */
const { state: hub } = require('../hub-state');

module.exports = function register(socket, ctx) {
    const { CHAT_ROOM, DASHBOARD_MEDIA_SEND_TIMEOUT_MS, DASHBOARD_SEND_TIMEOUT_MS, SERVICE_ROOM, chatActions,
        db, debugLog, emitToChat, emitToService, io, messageStore, path, phoneFormatter, schedulerBus,
        settleDashboardSend, waSources } = ctx;

    // ── Outgoing message storage (Phase A-7) ───────────────────────────────────────────────
    // message_create / send result / ACK may arrive in any order. Rows are upserted by the real
    // WhatsApp id (UNIQUE), enriched by later events, and status only moves forward. The old
    // "bind this id to the latest row of that number" heuristic is gone: it attached new ids to
    // older rows (e.g. a failed send), after which the new message was never stored.
    socket.on('service_outgoing_message_created', async (data) => {
        const { whatsappId, to, body, ack } = data || {};
        if (data && data.chatKind && data.chatKind !== 'direct') {
            try {
                if (!whatsappId || !data.chatKey || !(await waSources.allowedNow(data.chatKind, data.jid))) return;
                await waSources.storeSourceMessage({
                    chatKind: data.chatKind, chatKey: data.chatKey, text: body, whatsappId, type: 'sent',
                    status: messageStore.STATUS_FROM_ACK(ack || 1),
                    timestamp: data.timestamp ? new Date(data.timestamp * 1000).toISOString() : null,
                });
            } catch (e) { console.error('[Hub] Source outgoing message error:', e.message); }
            return;
        }
        const cleanNumber = phoneFormatter.formatNumber(to);
        if (!whatsappId || !cleanNumber) return; // groups/broadcasts are not stored here
        try {
            const row = await messageStore.upsertSentMessage({
                whatsappId,
                number: cleanNumber,
                text: body,
                status: messageStore.STATUS_FROM_ACK(ack || 1),
                timestamp: data.timestamp ? new Date(data.timestamp * 1000).toISOString() : null,
                sentVia: 'phone', // replaced by staff / ai / campaign when our own send result arrives
            });
            emitToChat(io, 'message_status_update', {
                id: row.id, whatsapp_id: row.whatsappId, whatsappId: row.whatsappId, status: row.status, ack,
            });
        } catch (e) {
            console.error('[Hub] Error in service_outgoing_message_created handler:', e.message);
        }
    });

    socket.on('service_message_ack', async (data) => {
        const { whatsappId, ack } = data || {};
        try {
            const result = await messageStore.applyAck(whatsappId, ack);
            if (!result.changed) return; // unknown yet (buffered) or not an advance: nothing to tell the UI

            await db.updateTemplateAnalyticStatus(whatsappId, result.status);
            if (typeof db.markCampaignRecipientAck === 'function') {
                db.markCampaignRecipientAck(whatsappId, result.status).catch((e) => console.error('[Campaign] ack tracking:', e.message));
            }
            emitToChat(io, 'message_status_update', {
                id: result.id, whatsapp_id: whatsappId, whatsappId, status: result.status, ack,
            });
            io.emit('analytics_update', { type: 'status', whatsapp_id: whatsappId, status: result.status });
        } catch (err) {
            console.error('Error updating ack status:', err);
        }
    });

    // --- Enterprise Outbox Status Confirmation ---
    // Scheduler-tracked sends are settled from the same result. This was a second
    // socket.on('service_message_result') listener; merged into the storage handler in B-5.4.
    const relaySchedulerResult = (data) => {
        if (data?.originalData?.schedulerTracked && data?.originalData?.reqId) {
            if (data.success) {
                schedulerBus.emit('scheduler_msg_sent', { reqId: data.originalData.reqId });
            } else {
                schedulerBus.emit('scheduler_msg_error', { reqId: data.originalData.reqId, error: data.error || 'Send failed', ...(data.notOnWhatsApp ? { notOnWhatsApp: true } : {}) });
            }
        }
    };

    socket.on('service_message_result', async (data) => {
        relaySchedulerResult(data);
        const { success, whatsappId, error, originalData = {}, notifyName } = data || {};
        const { to, text, contactId, contactName, mediaUrl, mediaType } = originalData;
        settleDashboardSend(originalData.correlationId);
        const timestamp = new Date().toISOString();
        const cleanNumber = phoneFormatter.formatNumber(to);
        const mediaPath = mediaUrl ? `/uploads/${path.basename(mediaUrl)}` : null;

        if (success) {
            // Smart Sync: Use fetched notifyName from WhatsApp if available
            const finalName = notifyName || contactName || 'Unknown';
            try {
                await db.syncCustomer(finalName, cleanNumber);
            } catch (syncErr) { }

            // Extract metadata if it's a specialized type
            const metadata = (mediaType === 'vcard' || mediaType === 'location') ? JSON.stringify(originalData) : null;

            debugLog(`[Server] Success result. campaignId: ${originalData.campaignId}`);
            let result;
            try {
                result = await messageStore.upsertSentMessage({
                    whatsappId,
                    number: cleanNumber,
                    text,
                    status: 'sent',
                    timestamp,
                    mediaPath,
                    mediaType,
                    quotedMsg: originalData.quotedText || (originalData.quotedMessageId ? '(Quoted Message)' : null),
                    metadata,
                    campaignId: originalData.campaignId || null,
                    correlationId: originalData.correlationId || null,
                    sentBy: originalData.sentBy || null,
                    sentVia: originalData.sentVia || (originalData.campaignId ? 'campaign' : (data.queueId ? 'ai' : null)),
                });
            } catch (storeErr) {
                console.error('[Hub] Failed to store sent message:', storeErr.message);
                return;
            }

            // Campaign tracking: one row per recipient (core/repositories/campaign-recipients.js)
            if (originalData.campaignId && typeof db.recordCampaignRecipient === 'function') {
                db.recordCampaignRecipient({
                    campaignId: originalData.campaignId, phone: cleanNumber, name: contactName || null,
                    status: ['sent', 'delivered', 'read'].includes(result.status) ? result.status : 'sent',
                    messageId: result.id, whatsappId: result.whatsappId,
                }).catch((e) => console.error('[Campaign] recipient tracking:', e.message));
            }

            // Record in Template Analytics if applicable
            if (originalData.templateId) {
                try {
                    await db.addTemplateAnalytic(originalData.templateId, result.id, result.whatsappId);
                    io.emit('analytics_update', { type: 'sent', templateId: originalData.templateId });
                } catch (anaErr) {
                    console.error('[Hub] Analytics Record Error:', anaErr);
                }
            }

            emitToChat(io, 'message-sent', {
                to: cleanNumber, text, contactId, contactName: finalName, id: result.id, timestamp, whatsapp_id: result.whatsappId,
                status: result.status,
                media_path: mediaPath, media_type: mediaType,
                quotedMsg: originalData.quotedText || (originalData.quotedMessageId ? '(Replying...)' : null),
                metadata: metadata,
                correlationId: originalData.correlationId || null
            });

            // --- Outbox Cleanup ---
            if (data.queueId) {
                try {
                    await db.deleteFromOutbox(data.queueId);
                    debugLog(`[Outbox] ✅ Entry ${data.queueId} cleared from queue.`);
                } catch (qErr) {
                    console.error('[Outbox] Failed to clear entry:', qErr);
                }
            }
            // Removed redundant new_message emit to prevent UI duplication
        } else {
            console.error('Service send error:', error);
            debugLog(`[Server] Error callback. campaignId: ${originalData.campaignId}`);
            const errorText = typeof error === 'string' ? error : (error?.message || 'Unknown Error');
            let failedRow = null;
            if (cleanNumber) {
                try {
                    failedRow = await chatActions.storeFailedSend({
                        number: cleanNumber, text, mediaPath, mediaType, error: errorText,
                        correlationId: originalData.correlationId || null, campaignId: originalData.campaignId || null,
                    });
                } catch (e) { console.error('[Hub] Could not store failed send:', e.message); }
            }
            if (originalData.campaignId && cleanNumber && typeof db.recordCampaignRecipient === 'function') {
                db.recordCampaignRecipient({
                    campaignId: originalData.campaignId, phone: cleanNumber, name: contactName || null, status: 'failed', error: errorText,
                }).catch((e) => console.error('[Campaign] recipient tracking:', e.message));
            }
            emitToChat(io, 'message-error', {
                to: cleanNumber || to, error: errorText, correlationId: originalData.correlationId || null,
                id: failedRow ? failedRow.id : null, text, timestamp: failedRow ? failedRow.timestamp : timestamp,
            });

            // --- Outbox Status Recovery & Retry Strategy ---
            if (data.queueId) {
                try {
                    const errorMsg = typeof error === 'string' ? error : (error?.message || 'Unknown');
                    const nonRetryable = ['Malformed Chat ID', 'Invalid Target Chat ID', 'not on WhatsApp', 'No LID for user'];
                    const isPermanent = nonRetryable.some(nr => errorMsg.toLowerCase().includes(nr.toLowerCase()));
                    await db.updateOutboxStatus(data.queueId, 'failed', errorMsg, isPermanent);
                    debugLog(`[Outbox] ❌ Entry ${data.queueId} marked as failed (permanent: ${isPermanent}).`);
                } catch (qErr) {
                    console.error('[Outbox] Failed to update fail status:', qErr);
                }
            }

        }
    });

    // --- FROM DASHBOARD ---
    socket.on('send-message', async (data = {}) => {
        const { to, text, mediaUrl, mediaType, quotedMessageId, attachments = [], templateId } = data;
        const cleanNumber = phoneFormatter.formatNumber(to);
        let chatId = `${cleanNumber}@c.us`;
        // The browser shows the message at once (pending) and matches every answer by this id
        const correlationId = chatActions.cleanCorrelationId(data.correlationId) || require('crypto').randomUUID();
        const failNow = async (error) => {
            let stored = null;
            try {
                stored = await chatActions.storeFailedSend({
                    number: cleanNumber, text, mediaPath: mediaUrl ? `/uploads/${path.basename(mediaUrl)}` : null,
                    mediaType, error, correlationId,
                });
            } catch (e) { console.error('[Hub] Could not store failed send:', e.message); }
            emitToChat(io, 'message-error', {
                to: cleanNumber || to, error, correlationId, id: stored ? stored.id : null,
                text, timestamp: stored ? stored.timestamp : new Date().toISOString(),
            });
        };

        // Re-send of a failed message: the failed copy is replaced by this new attempt
        if (data.retryOf) {
            try {
                if (await chatActions.removeFailedForRetry(data.retryOf, socket.user && socket.user.userId)) {
                    emitToChat(io, 'message_deleted', { id: parseInt(data.retryOf, 10), whatsappId: null });
                }
            } catch (e) { console.error('[Hub] Retry clean-up error:', e.message); }
        }

        // Group chat (switched on in Settings): reply into the group; switched-off groups get nothing
        const groupSource = await waSources.sourceByKey(String(to || '').replace(/[^\d-]/g, ''));
        if (groupSource && groupSource.kind === 'group') {
            if (!(await waSources.allowedNow('group', groupSource.jid))) {
                emitToChat(io, 'message-error', { to, error: 'This WhatsApp group is switched off in Settings.', correlationId });
                return;
            }
            chatId = groupSource.jid;
        }

        // Nothing would carry the message: say so now instead of leaving it waiting forever
        const workerOnline = (io.sockets.adapter.rooms.get(SERVICE_ROOM) || new Set()).size > 0;
        if (!workerOnline || hub.waStatus.state !== 'ready') {
            await failNow(workerOnline ? 'WhatsApp is not connected right now.' : 'The WhatsApp service is not running.');
            return;
        }
        const hasMedia = !!mediaUrl || (Array.isArray(attachments) && attachments.length > 0);
        hub.dashboardSends.set(correlationId, setTimeout(() => {
            hub.dashboardSends.delete(correlationId);
            emitToChat(io, 'message_send_unconfirmed', { to: cleanNumber || to, correlationId });
        }, hasMedia ? DASHBOARD_MEDIA_SEND_TIMEOUT_MS : DASHBOARD_SEND_TIMEOUT_MS));

        let finalText = text;
        /* Button formatting logic removed */

        const options = {};
        if (mediaType && mediaType.startsWith('audio/')) {
            options.sendAudioAsVoice = true;
        } else if (finalText && finalText.trim()) {
            options.caption = finalText;
        }

        let finalAttachments = attachments;
        // Map uploads path for attachments
        if (finalAttachments.length > 0) {
            finalAttachments = finalAttachments.map(att => ({
                ...att,
                url: att.url.startsWith('/uploads/') ? `uploads/${path.basename(att.url)}` : att.url,
                type: att.type,
                caption: att.caption
            }));
        }

        emitToService(io, 'service_send_message', {
            correlationId,
            sentBy: socket.user ? socket.user.userId : null,
            sentVia: 'staff',
            chatId, text: finalText, options,
            mediaPath: mediaUrl ? `uploads/${path.basename(mediaUrl)}` : null,
            to: cleanNumber, contactId: data.contactId, contactName: data.contactName, mediaUrl, mediaType,
            quotedMessageId,
            quotedText: data.quotedText,
            attachments: finalAttachments,
            templateId, // Pass templateId along to be saved on result
            city: data.city,
            companyName: data.companyName,
            address: data.address,
            email: data.email,
            lastPurchase: data.lastPurchase
        });
    });

    socket.on('chat-typing', (data = {}) => {
        const chatKey = String((data && data.chatKey) || '').slice(0, 60);
        if (!chatKey || !socket.user) return;
        socket.to(CHAT_ROOM).emit('agent_typing', { chatKey, userId: socket.user.userId, name: socket.user.name || 'Staff' });
    });

    socket.on('send-reaction', (data) => {
        const { whatsappId, reaction } = data;
        emitToService(io, 'service_send_reaction', { messageId: whatsappId, reaction });
    });

    socket.on('service_delete_result', (data = {}) => {
        const waiting = hub.deleteRequests.get(data.whatsappId);
        if (!waiting) return;
        hub.deleteRequests.delete(data.whatsappId);
        waiting.forEach((done) => done(data));
    });

    socket.on('service_media_result', (data = {}) => {
        const done = hub.mediaRequests.get(data.requestId);
        if (done) { hub.mediaRequests.delete(data.requestId); done(data); }
    });
};
