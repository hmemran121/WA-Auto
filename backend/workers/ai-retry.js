'use strict';
// AI retry: retries failed AI replies and queues un-replied messages every 2 minutes.
// Started by workers/index.js (never under NODE_ENV=test).
//
// Since 2026-12-17 a retried message goes through the normal auto-reply (core/messaging/auto-reply.js), so an
// order becomes a draft, a handover reaches staff, photos / voice notes are understood, and a paused customer is
// left alone. Before, only the text was sent: an order was confirmed to the customer but never created.
const { runAutoReply } = require('../core/messaging/auto-reply');
const { isOptOutMessage } = require('../core/messaging/opt-out');

/** The live reply may still be writing (model time, key switching, typing delay, outbox). */
const LIVE_REPLY_MS = 3 * 60 * 1000;
/** Nobody wants an automatic answer to yesterday's message. */
const MAX_AGE_HOURS = 24;

/** Queues one task per customer whose last messages nobody answered (the hub or the AI was down). */
const recoverUnrepliedMessages = async ({ db }, now = Date.now()) => {
    try {
        const profile = await db.getBusinessProfile();
        if (!profile || profile.ai_auto_reply_enabled !== 'true') return;

        // Oldest first: the newest message of each customer wins (the AI gets the earlier ones as history)
        const newest = new Map();
        (await db.getUnrepliedIncomingMessages(MAX_AGE_HOURS) || []).forEach((m) => newest.set(m.number, m));

        for (const m of newest.values()) {
            const receivedAt = new Date(m.timestamp);
            if (now - receivedAt.getTime() < LIVE_REPLY_MS) continue;
            if (isOptOutMessage(m.text)) continue;
            console.log(`[Offline-Recovery] ⚡ Queuing a reply for ${m.number}`);
            await db.addAIRetryTask(m.number, m.text, {
                userMessage: m.text,
                customerNumber: m.number,
                notifyName: m.contact_name || 'Customer',
                receivedAt: receivedAt.toISOString(),
                messageId: m.id,
                whatsappId: m.whatsapp_id || null,
                mediaPath: m.media_path || null,
                mediaType: m.media_type || null,
            });
        }
    } catch (e) {
        console.error('[Offline-Recovery Error]', e.message);
    }
};

const receivedTime = (p) => (p.receivedAt ? new Date(p.receivedAt).getTime() : 0);

/**
 * Runs the waiting tasks. A finished one stays as 'done' (the recovery scan then leaves its message alone; old
 * rows are removed at startup); a failed one comes back after a growing pause, at most 5 tries (ai-queue.js).
 */
const retryPendingTasks = async (ctx, now = Date.now()) => {
    const { db, phoneFormatter, parseJson } = ctx;
    const tasks = ((await db.getPendingAIRetryTasks(5)) || []).map((t) => ({ id: t.id, p: parseJson(t.payload) || {} }));
    const newest = new Map();
    tasks.forEach((t) => {
        const seen = newest.get(t.p.customerNumber);
        if (!seen || receivedTime(t.p) >= receivedTime(seen.p)) newest.set(t.p.customerNumber, t);
    });

    for (const task of tasks) {
        const { p } = task;
        try {
            let skip = null;
            if (newest.get(p.customerNumber) !== task) skip = 'a newer message is answered instead';
            else if (p.receivedAt && now - receivedTime(p) > MAX_AGE_HOURS * 3600 * 1000) skip = 'too old';
            else if (p.receivedAt && await db.hasRepliedSince(p.customerNumber, p.receivedAt)) skip = 'already answered';
            if (skip) {
                await db.updateAIRetryStatus(task.id, 'done', skip);
                continue;
            }

            await db.updateAIRetryStatus(task.id, 'processing');
            const out = await runAutoReply(ctx, {
                from: p.customerNumber,
                cleanFrom: phoneFormatter.formatNumber(p.customerNumber),
                text: p.userMessage,
                notifyName: p.notifyName || 'Customer',
                whatsappId: p.whatsappId || null,
                savedMsgId: p.messageId || `task-${task.id}`,
                timestamp: p.receivedAt,
                media: p.mediaPath ? { path: p.mediaPath, type: p.mediaType } : null,
                isRetry: true,
            });
            if (out.status === 'retry') throw new Error(out.error);
            await db.updateAIRetryStatus(task.id, 'done', out.status);
            console.log(`[AI-Retry-Worker] ✅ ${p.customerNumber}: ${out.status}`);
        } catch (taskErr) {
            console.error(`[AI-Retry-Worker] ❌ Retry failed for task ${task.id}:`, taskErr.message);
            await db.updateAIRetryStatus(task.id, 'failed', taskErr.message);
        }
    }
};

const start = (ctx) => {
    ctx.db.resetStaleAIRetryTasks()
        .then(() => recoverUnrepliedMessages(ctx))
        .catch((e) => console.error('[AI-Retry] Startup reset error:', e));

    let running = false; // a slow round (many keys, voice notes) must not overlap the next one
    setInterval(async () => {
        if (running) return;
        running = true;
        try {
            await recoverUnrepliedMessages(ctx);
            await retryPendingTasks(ctx);
        } catch (err) {
            console.error('[AI-Retry-Worker Internal Error]', err);
        } finally {
            running = false;
        }
    }, 2 * 60000);
};

module.exports = { start, recoverUnrepliedMessages, retryPendingTasks };
