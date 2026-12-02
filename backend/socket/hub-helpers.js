'use strict';
/**
 * Hub helpers shared by the socket handlers and the HTTP routes: worker request / answer bookkeeping,
 * inbox sync requests, history retention, WhatsApp source messages. Moved out of server.js (B-5.4).
 */
const { state: hub } = require('./hub-state');

module.exports = function createHubHelpers(ctx) {
    const { UPLOADS_DIR, emitToChat, emitToService, fs, io, path, phoneFormatter, storedFilename, waSources } = ctx;

    // Internal communication with WA-Service
    // ── WhatsApp sources (groups / status / channels / broadcast) ─────────────────────────────
    // Non-direct chats are kept only when switched on in Settings > WhatsApp sources. They are stored as
    // their own chats (messages.chat_kind), never as customers, and the AI never answers them.
    const sourceRefreshWaiters = new Set();
    const INBOX_COOLDOWN_MS = 60 * 1000;
    const HISTORY_RETENTION_DAYS = 730; // Q6: message text is kept >= 2 years; older WhatsApp history is not imported

    // "Load older messages from the phone": manual and rate-limited (WhatsApp may flag aggressive syncing)
    const OLDER_HISTORY_PER_CHAT_MS = 60 * 1000;
    const OLDER_HISTORY_PER_HOUR = 10;
    const isTooOld = (ts) => {
        const t = typeof ts === 'number' ? ts * 1000 : new Date(ts).getTime();
        return Number.isFinite(t) && Date.now() - t > HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
    };

    // Media re-download requests (staff press "download" on a message without its file)
    const MEDIA_REQUEST_TIMEOUT_MS = 45000;

    // "Delete for everyone" requests waiting for the worker's answer. The answer arrives on the worker's
    // socket; it used to be awaited with io.on(), which never fires for socket events, so every delete
    // timed out and reported failure although WhatsApp had deleted the message.
    const requestWhatsAppDelete = (whatsappId, timeoutMs = 15000) => new Promise((resolve) => {
        const done = (r) => { clearTimeout(timer); resolve(r); };
        const timer = setTimeout(() => {
            const list = (hub.deleteRequests.get(whatsappId) || []).filter((f) => f !== done);
            if (list.length) hub.deleteRequests.set(whatsappId, list); else hub.deleteRequests.delete(whatsappId);
            resolve({ success: false, error: 'WhatsApp did not answer in time.' });
        }, timeoutMs);
        hub.deleteRequests.set(whatsappId, [...(hub.deleteRequests.get(whatsappId) || []), done]);
        emitToService(io, 'service_delete_message', { whatsappId });
    });

    // Dashboard sends waiting for the worker's result: no answer in time -> the chat shows "unconfirmed"
    // (never "sent"), so staff check WhatsApp instead of trusting a single tick.
    const DASHBOARD_SEND_TIMEOUT_MS = 60 * 1000;
    const DASHBOARD_MEDIA_SEND_TIMEOUT_MS = 150 * 1000;
    const settleDashboardSend = (correlationId) => {
        const t = correlationId && hub.dashboardSends.get(correlationId);
        if (t) { clearTimeout(t); hub.dashboardSends.delete(correlationId); }
    };

    // Inbox thread index: full sync on 'ready' / manual Sync, delta (changed chats) every 10 minutes
    const INBOX_FULL_LIMIT = 5000;
    const requestInboxSync = (delta = false) => {
        hub.inboxRequestAt = Date.now();
        const since = delta && hub.lastThreadSyncSec ? hub.lastThreadSyncSec - 60 : 0; // 1 min overlap
        emitToService(io, 'service_get_inbox_chats', since ? { limit: INBOX_FULL_LIMIT, since } : { limit: INBOX_FULL_LIMIT });
    };

    const handleSourceMessage = async (data) => {
        const { chatKind, chatKey, jid, text, whatsappId, media, senderNumber, senderName, chatName, quotedMsg, metadata } = data;
        if (!chatKey || !(await waSources.allowedNow(chatKind, jid))) return; // switched off: drop
        if (chatKind === 'group' && chatName) await waSources.upsertSeen([{ jid, chatKey, kind: 'group', name: chatName }]);

        let mediaPath = null;
        if (media && media.data) {
            const filename = storedFilename(media.mimetype); // server-generated name (A-5)
            await fs.promises.writeFile(path.join(UPLOADS_DIR, filename), media.data, 'base64');
            mediaPath = `/uploads/${filename}`;
        }
        const cleanSender = senderNumber ? (phoneFormatter.formatNumber(senderNumber) || senderNumber) : null;
        const row = await waSources.storeSourceMessage({
            chatKind, chatKey, text, whatsappId, mediaPath, mediaType: media ? media.mimetype : null,
            senderNumber: cleanSender, senderName, quotedMsg, metadata: metadata ? (typeof metadata === 'string' ? JSON.parse(metadata) : metadata) : null,
            timestamp: new Date().toISOString(),
        });
        if (!row) return; // already stored
        const source = await waSources.sourceByKey(chatKey);
        emitToChat(io, 'new_message', {
            id: row.id, number: chatKey, text, timestamp: row.timestamp, status: 'received', type: 'received',
            contactName: (source && source.name) || chatName || chatKey, whatsapp_id: whatsappId,
            media_path: mediaPath, media_type: row.media_type, quotedMsg,
            chat_kind: chatKind, sender_number: cleanSender, sender_name: senderName,
            sender_customer_name: await waSources.customerNameFor(cleanSender),
        });
    };

    return { sourceRefreshWaiters, INBOX_COOLDOWN_MS, HISTORY_RETENTION_DAYS, OLDER_HISTORY_PER_CHAT_MS, OLDER_HISTORY_PER_HOUR, isTooOld, MEDIA_REQUEST_TIMEOUT_MS, requestWhatsAppDelete, DASHBOARD_SEND_TIMEOUT_MS, DASHBOARD_MEDIA_SEND_TIMEOUT_MS, settleDashboardSend, INBOX_FULL_LIMIT, requestInboxSync, handleSourceMessage };
};
