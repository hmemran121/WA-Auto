'use strict';
// Background workers of the hub (Phase B-5.2). server.js calls startAll(ctx) once; tests never start them.
const memoryPulse = require('./memory-pulse');
const outboxDispatcher = require('./outbox-dispatcher');
const aiConfigRecovery = require('./ai-config-recovery');
const aiRetry = require('./ai-retry');
const inboxDeltaSync = require('./inbox-delta-sync');
const chatReminders = require('./chat-reminders');

/**
 * ctx: { db, io, aiService, phoneFormatter, parseJson, emitToService, emitToChat,
 *        requestInboxSync, chatWorkspace, conversations, webPush }
 */
const startAll = (ctx) => {
    if (process.env.NODE_ENV === 'test') return false;
    memoryPulse.start(ctx);
    outboxDispatcher.start(ctx);
    aiConfigRecovery.start(ctx);
    aiRetry.start(ctx);
    inboxDeltaSync.start(ctx);
    chatReminders.start(ctx);
    return true;
};

module.exports = { startAll };
