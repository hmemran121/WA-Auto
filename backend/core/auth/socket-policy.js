/**
 * socket-policy.js — who may send which Socket.io event to the hub, and how the hub talks to the
 * WhatsApp worker (Phase A-4).
 *
 * Before A-4 any client (even unauthenticated) could emit `send-message` (send WhatsApp messages),
 * fake `service_*` events (inject inbound messages, ACKs, account info), and every
 * `io.emit('service_send_message', ...)` was broadcast to every browser.
 *
 * Now:
 *  - every connection is authenticated (user via cookie/bearer, or the worker via service token)
 *  - browsers may only emit BROWSER_EVENTS, each gated by a permission
 *  - only the worker may emit SERVICE_EVENTS
 *  - anything else is dropped (default deny) and logged
 *  - hub -> worker commands go to the SERVICE_ROOM only (emitToService)
 *  - live chat contents (new messages, sends, ticks, deletions, history) go to CHAT_ROOM only:
 *    signed-in users with `chat.view` (emitToChat). They used to be broadcast to every browser,
 *    so e.g. an accountant without chat access still received every customer conversation.
 */
'use strict';

const crypto = require('crypto');
const { hasPermission } = require('./permissions');

const SERVICE_ROOM = 'wa-service';
const CHAT_ROOM = 'chat-viewers';
const SUPERADMIN_ONLY = Symbol('superadmin-only');

/** Events a signed-in browser may emit, and the permission each needs. */
const BROWSER_EVENTS = Object.freeze({
    get_status: 'dashboard.view',
    'get-inbox-chats': 'chat.view',
    'fetch-more-history': 'chat.view',
    'request-older-history': 'chat.view', // ask the phone for older messages (rate-limited)
    'send-message': 'chat.send',
    'send-reaction': 'chat.send',
    'chat-typing': 'chat.send', // "X is typing…" shown to other staff (no contents)
    'restart-service': 'whatsapp.manage',
    'sync-contacts': 'whatsapp.manage',
    'wa-logout': 'whatsapp.manage',
    update_campaign_content: 'campaign.run',
    update_execution_delays: 'campaign.run',
    direct_inspect_chat: SUPERADMIN_ONLY, // debug relay into WhatsApp Web
});

/** Events only the WhatsApp worker may emit. */
const SERVICE_EVENTS = new Set([
    'service_status_update',
    'service_account_info',
    'service_new_message',
    'service_message_ack',
    'service_message_result',
    'service_message_reaction',
    'service_reaction_result',
    'service_outgoing_message_created',
    'service_contacts_sync_result',
    'service_history_result',
    'service_inbox_chats_result',
    'service_sources_result', // groups/channels the account is in (WhatsApp sources settings)
    'service_older_history_result',
    'service_media_result',
    'service_direct_inspect_chat_result',
    'service_delete_result',
    'service_registration_result',
    'scheduler_msg_sent',
    'scheduler_msg_error',
    'process_start',
    'process_update',
    'process_end',
    'scheduled_campaign_update',
]);

/** Socket.io lifecycle events that are never filtered. */
const RESERVED_EVENTS = new Set(['disconnect', 'disconnecting', 'error']);

/**
 * @param {{ isService?: boolean, user?: { role: string } }} socket
 * @param {string} event
 * @returns {boolean}
 */
const canHandleEvent = (socket, event) => {
    if (RESERVED_EVENTS.has(event)) return true;
    if (socket.isService) return SERVICE_EVENTS.has(event);
    const rule = BROWSER_EVENTS[event];
    if (!rule || !socket.user) return false;
    if (rule === SUPERADMIN_ONLY) return socket.user.role === 'superadmin';
    return hasPermission(socket.user.role, rule);
};

/**
 * Wraps socket.on so every handler registered on this socket is policy-checked first.
 * Call once per connection, before registering handlers.
 */
const enforceEventPolicy = (socket, log = console.warn) => {
    const rawOn = socket.on.bind(socket);
    socket.on = (event, handler) => rawOn(event, (...args) => {
        if (canHandleEvent(socket, event)) return handler(...args);
        const who = socket.isService ? 'wa-service' : (socket.user ? `${socket.user.role}:${socket.user.userId}` : 'anonymous');
        log(`[SOCKET-POLICY] Dropped "${event}" from ${who} (socket ${socket.id}).`);
        return undefined;
    });
    return socket;
};

/**
 * Hub -> WhatsApp worker. Never broadcast service commands (they carry message contents).
 * Every send gets a hub-assigned correlationId (Phase A-7). The worker echoes the payload back as
 * `originalData` in service_message_result, so the stored row can be traced to its dispatch.
 */
const emitToService = (io, event, payload) => {
    const target = io && typeof io.to === 'function' ? io.to(SERVICE_ROOM) : io;
    let out = payload;
    if (event === 'service_send_message' && payload && typeof payload === 'object' && !payload.correlationId) {
        out = { ...payload, correlationId: crypto.randomUUID() };
    }
    return target.emit(event, out);
};

/** Puts a signed-in browser into the rooms its permissions allow (call once on connect). */
const joinPermissionRooms = (socket) => {
    if (!socket || socket.isService || !socket.user) return;
    if (hasPermission(socket.user.role, 'chat.view')) socket.join(CHAT_ROOM);
};

/** Hub -> browsers that may read chats. Use for anything carrying message contents. */
const emitToChat = (io, event, payload) => {
    const target = io && typeof io.to === 'function' ? io.to(CHAT_ROOM) : io;
    return target.emit(event, payload);
};

module.exports = {
    SERVICE_ROOM,
    CHAT_ROOM,
    joinPermissionRooms,
    emitToChat,
    BROWSER_EVENTS,
    SERVICE_EVENTS,
    canHandleEvent,
    enforceEventPolicy,
    emitToService,
};
