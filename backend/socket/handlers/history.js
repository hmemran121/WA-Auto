'use strict';
/**
 * Socket.io hub handlers: Chat history and the inbox thread index: fetch / import history, inbox sync, older messages from the phone.
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */
const { state: hub } = require('../hub-state');
const { isWhatsAppSystemId } = require('../../core/messaging/system-senders');
const { parseMsgId } = require('../../core/messaging/wa-ids');

module.exports = function register(socket, ctx) {
    const { INBOX_COOLDOWN_MS, OLDER_HISTORY_PER_CHAT_MS, OLDER_HISTORY_PER_HOUR, UPLOADS_DIR, conversations,
        db, emitToChat, emitToService, fs, io, isTooOld, looksLikeGroupKey, path, phoneFormatter,
        requestInboxSync, storedFilename, waSources } = ctx;

    socket.on('fetch-more-history', async (data) => {
        const { chatId, lastMsgId, limit = 30 } = data;

        // Safety check to prevent "No LID" error from invalid identifiers
        if (!chatId || typeof chatId !== 'string' || chatId.length < 5 || chatId === 'status@broadcast' || /^[a-zA-Z]+$/.test(chatId)) {
            console.warn(`[Hub] Invalid chatId provided for history fetch: ${chatId || 'undefined'}`);
            socket.emit('history_loaded', { chatId, rawChatId: data?.rawChatId || chatId, messages: [] });
            return;
        }

        const cleanNumber = phoneFormatter.formatNumber(chatId);
        const histSource = await waSources.sourceByKey(String(chatId).replace(/[^\d-]/g, '')).catch(() => null);
        if (histSource && !(await waSources.allowedNow(histSource.kind, histSource.jid))) {
            socket.emit('history_loaded', { chatId: cleanNumber, rawChatId: data?.rawChatId || chatId, messages: [] });
            return;
        }
        console.log(`[Hub] Requesting more history for ${cleanNumber} (Last ID: ${lastMsgId})`);

        try {
            let beforeTimestamp = data.beforeTimestamp || null;
            let waLastMsgId = lastMsgId;

            if (lastMsgId) {
                try {
                    let msgRow = null;
                    const isNumeric = !isNaN(Number(lastMsgId)) && /^\d+$/.test(String(lastMsgId).trim());
                    if (isNumeric) {
                        msgRow = await db.getMessageById(Number(lastMsgId));
                    } else {
                        msgRow = await db.getMessageByWhatsappId(String(lastMsgId));
                    }

                    if (msgRow) {
                        if (msgRow.timestamp) beforeTimestamp = msgRow.timestamp;
                        if (msgRow.whatsapp_id && !msgRow.whatsapp_id.startsWith('WA_SENT_')) {
                            waLastMsgId = msgRow.whatsapp_id;
                        } else {
                            // Find closest real whatsapp_id before or at this timestamp
                            const realRow = await db.getLatestRealWhatsappIdBefore(cleanNumber, msgRow.timestamp || new Date().toISOString());
                            if (realRow?.whatsapp_id) {
                                waLastMsgId = realRow.whatsapp_id;
                            }
                        }
                    }
                } catch (e) {}
            }

            // Priority 1: Check Local Database for fast response
            const localHistory = await db.getChatHistory(cleanNumber, lastMsgId, limit);

            if (localHistory && localHistory.length > 0) {
                console.log(`[Hub] Found ${localHistory.length} messages in local DB for ${cleanNumber}`);
                socket.emit('history_loaded', { chatId: cleanNumber, rawChatId: data.rawChatId || chatId, messages: localHistory });
            }

            // When scrolling up (lastMsgId provided), if local DB already has sufficient older messages, no need to query WA Service yet
            if (lastMsgId && localHistory && localHistory.length >= limit) {
                return;
            }

            // Priority 2: Request from WhatsApp Service (to sync latest messages or fetch older WhatsApp backlog)
            console.log(`[Hub] Syncing history with WA service for ${cleanNumber}${waLastMsgId ? ' before ' + waLastMsgId : (beforeTimestamp ? ' before ' + beforeTimestamp : ' (latest)')}`);
            emitToService(io, 'service_fetch_more_history', { 
                ...data, 
                chatId: cleanNumber, 
                rawChatId: data.rawChatId || chatId, 
                lastMsgId: waLastMsgId, 
                beforeTimestamp, 
                limit: Math.max(limit, 40),
                // groups: the worker opens the group itself instead of resolving a phone number
                ...(histSource ? { jid: histSource.jid, chatKind: histSource.kind } : {}),
            });
        } catch (err) {
            console.error('[Hub] Local history fetch error:', err);
            // Fallback to service on error
            emitToService(io, 'service_fetch_more_history', { ...data, chatId: cleanNumber, rawChatId: data.rawChatId || chatId });
        }
    });

    socket.on('service_history_result', async (data) => {
        const { success, chatId, error } = data;
        const cleanNumber = phoneFormatter.formatNumber(chatId) || chatId;
        if (!success) return emitToChat(io, 'history_error', { chatId: cleanNumber, error });

        // F10 (2026-12-09): never store WhatsApp's own notices (chat 0@c.us, status@broadcast) in a customer's or a
        // group's chat. The worker's history lookup once matched 0@c.us for almost any chat; this is the hub's guard.
        const all = Array.isArray(data.messages) ? data.messages : [];
        const messages = all.filter((m) => !isWhatsAppSystemId(parseMsgId(m && m.whatsappId).remote));
        if (messages.length < all.length) {
            console.warn(`[Hub] History for ${cleanNumber}: dropped ${all.length - messages.length} message(s) from a WhatsApp system account.`);
        }

        console.log(`[Hub] Received ${messages.length} messages for chat ${cleanNumber}`);

        if (data.chatKind && data.chatKind !== 'direct') {
            try {
                const saved = [];
                for (const msg of messages) {
                    if (!msg.text || isTooOld(msg.timestamp)) continue;
                    const fromMe = !!msg.fromMe;
                    const senderNumber = fromMe ? null : (msg.authorNumber ? (phoneFormatter.formatNumber(msg.authorNumber) || msg.authorNumber) : null);
                    const row = await waSources.storeSourceMessage({
                        chatKind: data.chatKind, chatKey: cleanNumber, text: msg.text, whatsappId: msg.whatsappId,
                        type: fromMe ? 'sent' : 'received', status: msg.status || (fromMe ? 'sent' : 'read'),
                        timestamp: typeof msg.timestamp === 'number' ? new Date(msg.timestamp * 1000).toISOString() : msg.timestamp,
                        senderNumber, senderName: msg.authorName || null,
                    });
                    if (row) saved.push({ ...row, phone: cleanNumber, sender_customer_name: await waSources.customerNameFor(senderNumber) });
                }
                emitToChat(io, 'history_loaded', { chatId: cleanNumber, rawChatId: data.rawChatId || chatId, messages: saved, hasOlderOnPhone: !!data.hasOlderOnPhone });
            } catch (e) { console.error('[Hub] Group history store error:', e.message); }
            return;
        }

        try {
            const savedMessages = [];
            for (const msg of messages) {
                if (isTooOld(msg.timestamp)) continue; // outside the retention window (Q6)
                let mediaPath = null;
                if (msg.media) {
                    // Phase A-5 (C-4): server-generated name, never the payload's filename
                    const filename = storedFilename(msg.media.mimetype);
                    const fullPath = path.join(UPLOADS_DIR, filename);
                    await fs.promises.writeFile(fullPath, msg.media.data, 'base64');
                    mediaPath = `/uploads/${filename}`;
                }

                const timestamp = typeof msg.timestamp === 'number' 
                    ? new Date(msg.timestamp * 1000).toISOString() 
                    : (msg.timestamp || new Date().toISOString());
                const msgType = msg.type || (msg.fromMe ? 'sent' : 'received');
                const status = msg.status || (msgType === 'sent' ? 'sent' : 'read');

                if (!msg.text && !msg.media && !mediaPath) continue;

                const result = await db.addMessage(
                    cleanNumber,
                    msg.text,
                    timestamp,
                    status,
                    msgType,
                    msg.whatsappId,
                    mediaPath,
                    msg.media ? msg.media.mimetype : (msg.mediaType || null)
                );

                if (!result || result.skipped) continue;

                const savedId = result?.id || null;
                const msgAck = msg.ack !== undefined ? msg.ack : (msg.fromMe ? (status === 'read' ? 3 : (status === 'delivered' ? 2 : 1)) : 3);
                savedMessages.push({
                    ...msg,
                    id: savedId,
                    number: cleanNumber,
                    phone: cleanNumber,
                    timestamp,
                    status,
                    ack: msgAck,
                    media_path: mediaPath,
                    media_type: msg.media ? msg.media.mimetype : (msg.mediaType || null)
                });
            }

            emitToChat(io, 'history_loaded', { chatId: cleanNumber, rawChatId: data.rawChatId || chatId, messages: savedMessages, hasOlderOnPhone: !!data.hasOlderOnPhone });
        } catch (err) {
            console.error('[Hub] History DB sync error:', err);
        }
    });

    // --- Active Inbox Chats Sync Engine ---
    socket.on('get-inbox-chats', (data) => {
        // In-flight guard: one inbox sync at a time (the UI asks on mount AND on connect)
        if (Date.now() - hub.inboxRequestAt < 15000) return;
        // Cooldown: a sync that finished < 60 s ago is reused (the manual Sync button sends force)
        if (!(data && data.force) && Date.now() - hub.inboxCompletedAt < INBOX_COOLDOWN_MS) {
            socket.emit('inbox_chats_loaded', { count: hub.lastInboxChats.length, cached: true });
            return;
        }
        console.log(`[Hub] Inbox sync requested by a user${data && data.force ? ' (manual)' : ''}`);
        requestInboxSync(false);
    });

    socket.on('request-older-history', async (data = {}) => {
        const chatKey = String(data.chatId || '').replace(/[^\d-]/g, '');
        const answer = (status, message) => socket.emit('older_history_status', { chatId: chatKey, status, message });
        if (!chatKey) return answer('error', 'Unknown chat');
        if (hub.waStatus.state !== 'ready') return answer('error', 'WhatsApp is not connected.');
        const now = Date.now();
        if (now - (hub.olderHistoryLastByChat.get(chatKey) || 0) < OLDER_HISTORY_PER_CHAT_MS) {
            return answer('limited', 'Please wait a minute before asking the phone again for this chat.');
        }
        hub.olderHistoryWindow = hub.olderHistoryWindow.filter((t) => now - t < 60 * 60 * 1000);
        if (hub.olderHistoryWindow.length >= OLDER_HISTORY_PER_HOUR) {
            return answer('limited', `At most ${OLDER_HISTORY_PER_HOUR} phone history requests per hour.`);
        }
        const source = await waSources.sourceByKey(chatKey).catch(() => null);
        if (source && !(await waSources.allowedNow(source.kind, source.jid))) return answer('error', 'This source is switched off.');
        hub.olderHistoryLastByChat.set(chatKey, now);
        hub.olderHistoryWindow.push(now);
        answer('requested', 'Asking the phone for older messages…');
        emitToService(io, 'service_request_older_history', {
            chatId: chatKey, ...(source ? { jid: source.jid } : {}), requestId: `${chatKey}:${now}`,
        });
    });

    socket.on('service_older_history_result', (data = {}) => {
        const chatKey = String(data.chatId || '');
        const messages = {
            done: 'Older messages arrived from the phone.',
            pending: 'The phone has not answered yet (is it online?). Try again in a minute.',
            end: 'This is the beginning of the chat.',
            unavailable: 'This WhatsApp Web version cannot fetch older messages.',
            error: data.reason || 'Could not fetch older messages.',
        };
        emitToChat(io, 'older_history_status', { chatId: chatKey, status: data.status || 'error', message: messages[data.status] || messages.error });
    });

    socket.on('service_inbox_chats_result', async (data) => {
        const { success, error } = data;
        hub.inboxRequestAt = 0;
        // 1:1 chats only: a group must never become a customer (recognised by jid, not by isGroup)
        const chats = Array.isArray(data.chats)
            ? data.chats.filter((c) => !String(c.chatId || '').endsWith('@g.us') && !looksLikeGroupKey(c.phone))
            : null;
        if (!success || !Array.isArray(chats)) {
            emitToChat(io, 'inbox_chats_error', { error: error || 'Failed to fetch chats' });
            return;
        }

        try {
            // Thread metadata only: a WhatsApp chat is a conversation, not a customer (customers are
            // created by real incoming messages, orders or the contact sync)
            const written = await conversations.upsertThreads(chats.map((chat) => ({
                chatKey: chat.phone,
                jid: chat.chatId,
                name: chat.name,
                lastActivityAt: (chat.lastMessage && chat.lastMessage.timestamp) || chat.timestamp,
                preview: chat.lastMessage ? chat.lastMessage.body : null,
                direction: chat.lastMessage ? (chat.lastMessage.fromMe ? 'out' : 'in') : null,
                unread: chat.unreadCount,
                archived: chat.archived,
                pinned: chat.pinned,
            })));
            console.log(`[Hub] 📥 Inbox: ${written} conversation(s) updated${data.since ? ' (delta)' : ` (full sync, ${data.total ?? chats.length} chats on the phone)`}.`);
            hub.lastThreadSyncSec = Math.floor(Date.now() / 1000);
            hub.inboxCompletedAt = Date.now();
            hub.lastInboxChats = chats;
            emitToChat(io, 'inbox_chats_loaded', { count: chats.length, delta: !!data.since });
            io.emit('data_refreshed');
        } catch (err) {
            console.error('[Hub] Error processing inbox chats:', err);
        }
    });
};
