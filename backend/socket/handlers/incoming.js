'use strict';
/**
 * Socket.io hub handlers: Incoming WhatsApp messages and reactions (the AI auto-reply runs in core/messaging/auto-reply.js).
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */
const { runAutoReply } = require('../../core/messaging/auto-reply');
const { handleIncomingOptOut } = require('../../core/messaging/opt-out');
const { isWhatsAppSystemId } = require('../../core/messaging/system-senders');

module.exports = function register(socket, ctx) {
    const { UPLOADS_DIR, assetFileExists, chatWorkspace, db, emitToChat, fs, getFileHash, handleSourceMessage,
        io, path, phoneFormatter, storedFilename, webPush } = ctx;

    socket.on('service_new_message', async (data) => {
        if (data && data.chatKind && data.chatKind !== 'direct') {
            try { await handleSourceMessage(data); } catch (e) { console.error('[Hub] Source message error:', e.message); }
            return;
        }
        const { from, text, whatsappId, media, notifyName, quotedMsg, metadata } = data;
        let mediaPath = null;
        let mediaType = null;

        if (media) {
            // Phase A-5 (C-4): the stored name is generated here; media.filename from the payload is
            // never used as a path (it used to be, which allowed writing "../server.js").
            const storedName = storedFilename(media.mimetype);
            const tempFileName = `temp_${storedName}`;
            const tempPath = path.join(UPLOADS_DIR, tempFileName);
            fs.writeFileSync(tempPath, media.data, 'base64');

            try {
                const fileHash = await getFileHash(tempPath);
                // Reuse only if the stored file still exists (a stale row used to return a broken URL)
                const existingAsset = await db.getAssetByHash(fileHash);

                if (assetFileExists(existingAsset)) {
                    console.log(`[SIS] Incoming duplicate detected. Reusing: ${existingAsset.url}`);
                    fs.unlinkSync(tempPath);
                    mediaPath = existingAsset.url;
                } else {
                    const finalPath = path.join(UPLOADS_DIR, storedName);
                    fs.renameSync(tempPath, finalPath);
                    mediaPath = `/uploads/${storedName}`;
                    await db.saveAsset({
                        hash: fileHash,
                        url: mediaPath,
                        type: media.mimetype,
                        filename: storedName
                    });
                }
            } catch (e) {
                console.error('[SIS] Incoming Hash Error:', e);
                mediaPath = `/uploads/${tempFileName}`; // Fallback to temp if hashing fails
            }
            mediaType = media.mimetype;
        } else if (data.mediaTypeHint) {
            mediaType = String(data.mediaTypeHint).slice(0, 50); // no file yet: "download" can retry it later
        }

        const timestamp = new Date().toISOString();

        // 🔒 GUARD 1.5: Reject Non-Numeric or Malformed Senders (Prevents @c.us loop)
        const cleanFrom = phoneFormatter.formatNumber(from);
        // F8 (2026-12-09): WhatsApp's own system account (0@c.us) used to pass ("0" is not empty): it was shown
        // as a chat "0" and the AI auto-reply answered it. It is ignored like status@broadcast.
        if (isWhatsAppSystemId(from)) {
            if (from !== 'status@broadcast') console.log(`[Hub] Ignored a message from a WhatsApp system account (${from}): not shown, not answered.`);
            return;
        }
        if (!cleanFrom) {
            return; // Silently ignore non-customer senders
        }

        // Preserve existing contact name if current notifyName is generic or Guest
        let finalContactName = notifyName;
        try {
            const existingCustomer = await new Promise((resolve) => {
                db.getCustomerByPhone(cleanFrom, (err, row) => resolve(row));
            });
            if (existingCustomer?.name && existingCustomer.name !== 'Unknown' && existingCustomer.name !== 'Guest') {
                finalContactName = existingCustomer.name;
            }
        } catch (e) { }

        // Smart Sync: Automagically save/update customer
        try {
            await db.syncCustomer(finalContactName, cleanFrom);
        } catch (syncErr) {
            console.error('[Hub] Sync Error:', syncErr.message);
        }

        const savedMsg = await db.addMessage(cleanFrom, text, timestamp, 'received', 'received', whatsappId, mediaPath, mediaType, null, quotedMsg, metadata);
        if (savedMsg && savedMsg.id) {
            webPush.notifyIncoming({ chatKey: cleanFrom, name: finalContactName, text }).catch(() => {});
            chatWorkspace.wakeOnIncoming(cleanFrom)
                .then((woke) => { if (woke) emitToChat(io, 'conversation_updated', { chat_key: cleanFrom, snoozed_until: null, snooze_note: null }); })
                .catch(() => { /* before the chat-workspace migration */ });
        }

        // Track Response in Analytics
        try {
            await db.recordTemplateResponse(cleanFrom);
            io.emit('analytics_update', { type: 'response', number: cleanFrom });
        } catch (resErr) {
            console.error('[Hub] Analytics Response Error:', resErr);
        }

        emitToChat(io, 'new_message', {
            id: savedMsg.id,
            number: cleanFrom,
            text,
            timestamp,
            status: 'received',
            type: 'received',
            contactName: finalContactName || 'Unknown',
            whatsapp_id: whatsappId,
            media_path: mediaPath,
            media_type: mediaType,
            quotedMsg: quotedMsg,
            metadata: metadata
        });

        // Opt-out ("STOP", "মেসেজ দিবেন না"): blocklisted for campaigns, one confirmation, no AI reply to it
        if (!mediaPath && await handleIncomingOptOut({ db, io }, { cleanFrom, text })) return;

        // Campaign reply: belongs to the newest campaign message of the last 7 days (replied_at, first reply)
        if (typeof db.recordCampaignReply === 'function') {
            try {
                const reply = await db.recordCampaignReply(cleanFrom, text || (mediaType ? `[${mediaType}]` : ''));
                if (reply) {
                    if (reply.first) await db.addCustomerTags(cleanFrom, ['campaign_replied']).catch(() => { });
                    io.emit('campaign_recipient_update', { campaignId: reply.campaign_id, number: cleanFrom, replied: true });
                }
            } catch (e) { console.error('[Campaign] reply tracking:', e.message); }
        }

        // AI auto-reply (guards, photo / voice note understanding, cache layers, model reply, intel, order draft,
        // outbox): core/messaging/auto-reply.js
        await runAutoReply(ctx, {
            from, cleanFrom, text, notifyName, whatsappId, savedMsgId: savedMsg.id, timestamp,
            media: mediaPath ? { path: mediaPath, type: mediaType } : null,
        });
    });

    socket.on('service_message_reaction', async (data) => {
        const { whatsappId, reaction, senderId } = data;
        try {
            await db.updateMessageReaction(whatsappId, reaction);
            emitToChat(io, 'message_reaction_update', { whatsapp_id: whatsappId, reaction, sender_id: senderId });
        } catch (err) {
            console.error('Error updating reaction:', err);
        }
    });

    socket.on('service_reaction_result', async (data) => {
        const { success, messageId, reaction } = data;
        if (success) {
            try {
                await db.updateMessageReaction(messageId, reaction);
                emitToChat(io, 'message_reaction_update', { whatsapp_id: messageId, reaction });
            } catch (err) {
                console.error('Error updating reaction result:', err);
            }
        }
    });
};
