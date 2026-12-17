'use strict';
/**
 * AI retry queue (ai_generation_queue) and the look-ups of the AI retry worker (workers/ai-retry.js):
 * failed AI replies are retried, and customer messages that nobody answered while the hub was offline are
 * queued. Ported from db.js in B-4.3 with the same names and result shapes; db.js re-exports these.
 * payload is jsonb: it comes back as an object, and text search on it needs payload::text.
 */
const { one, many, changes } = require('./base');
const { formatNumber } = require('../../utils/phoneFormatter');

const addAIRetryTask = async (chatId, userMessage, payload, ctx) => {
    const row = await one(
        'INSERT INTO ai_generation_queue (chat_id, user_message, payload) VALUES ($1, $2, $3) RETURNING id',
        [chatId, userMessage, JSON.stringify(payload)],
        ctx,
    );
    return { id: row ? row.id : null };
};

/** Waiting tasks with fewer than 5 tries, oldest first; a failed one rests 2 min per try before the next. */
const getPendingAIRetryTasks = async (limit = 5, ctx) => many(
    `SELECT * FROM ai_generation_queue
     WHERE retry_count < 5
       AND (status = 'pending' OR (status = 'failed' AND updated_at <= now() - retry_count * interval '2 minutes'))
     ORDER BY id ASC LIMIT $1`,
    [limit],
    ctx,
);

/** 'failed' counts one try. */
const updateAIRetryStatus = async (id, status, error = null, ctx) => ({
    changes: await changes(
        status === 'failed'
            ? 'UPDATE ai_generation_queue SET status = $1, last_error = $2, retry_count = retry_count + 1, updated_at = CURRENT_TIMESTAMP WHERE id = $3'
            : 'UPDATE ai_generation_queue SET status = $1, last_error = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
        [status, error, id],
        ctx,
    ),
});

const deleteAIRetryTask = async (id, ctx) => ({ changes: await changes('DELETE FROM ai_generation_queue WHERE id = $1', [id], ctx) });

/** Startup: tasks left 'processing' by a crash go back to 'pending'; finished / given-up ones go after 7 days. */
const resetStaleAIRetryTasks = async (ctx) => {
    await changes(
        `DELETE FROM ai_generation_queue
         WHERE (status = 'done' OR (status = 'failed' AND retry_count >= 5)) AND updated_at < now() - interval '7 days'`, [], ctx);
    return { changes: await changes("UPDATE ai_generation_queue SET status = 'pending' WHERE status = 'processing'", [], ctx) };
};

/** Did staff (or the AI) send this customer anything after sinceTimestamp? */
const hasRepliedSince = async (number, sinceTimestamp, ctx) => !!(await one(
    "SELECT id FROM messages WHERE number = $1 AND type = 'sent' AND timestamp > $2 LIMIT 1",
    [formatNumber(number), sinceTimestamp],
    ctx,
));

/**
 * Customer messages of the last `hours` with no later answer, nothing in the outbox or AI queue for the
 * number, and AI not paused / handed over for the customer (offline recovery), oldest first. A finished or
 * given-up task (5 tries) covers only the messages that came before it.
 */
const getUnrepliedIncomingMessages = async (hours = 24, ctx) => many(
    `SELECT m1.id, m1.number, m1.text, m1.timestamp, m1.metadata, m1.whatsapp_id, m1.media_path, m1.media_type, c.name AS contact_name
     FROM messages m1
     LEFT JOIN customers c ON c.number = m1.number
     WHERE m1.type = 'received'
       AND m1.timestamp >= $1
       AND (c.ai_paused IS NULL OR c.ai_paused = 0)
       AND (c.handover_requested IS NULL OR c.handover_requested = 0)
       AND NOT EXISTS (
           SELECT 1 FROM messages m2
           WHERE m2.number = m1.number
             AND (m2.type = 'sent' OR m2.type = 'outbox' OR m2.type LIKE 'error%' OR m2.type = 'failed')
             AND m2.timestamp >= m1.timestamp)
       AND NOT EXISTS (SELECT 1 FROM outgoing_queue oq WHERE oq.chat_id LIKE '%' || m1.number || '%')
       AND NOT EXISTS (
           SELECT 1 FROM ai_generation_queue agq
           WHERE (agq.chat_id LIKE '%' || m1.number || '%' OR agq.payload::text LIKE '%' || m1.number || '%')
             AND (agq.status IN ('pending', 'processing') OR (agq.status = 'failed' AND agq.retry_count < 5)
                  OR agq.created_at >= m1.timestamp))
     ORDER BY m1.id ASC`,
    [new Date(Date.now() - hours * 60 * 60 * 1000).toISOString()],
    ctx,
);

/** A pending or processing task for this number (by chat id or inside the payload). */
const isAIRetryQueuedForNumber = async (number, ctx) => {
    const cleanNumber = formatNumber(number);
    return !!(await one(
        "SELECT id FROM ai_generation_queue WHERE (chat_id = $1 OR payload::text LIKE $2) AND status IN ('pending', 'processing')",
        [cleanNumber, `%${cleanNumber}%`],
        ctx,
    ));
};

module.exports = {
    addAIRetryTask, getPendingAIRetryTasks, updateAIRetryStatus, deleteAIRetryTask, resetStaleAIRetryTasks,
    hasRepliedSince, getUnrepliedIncomingMessages, isAIRetryQueuedForNumber,
};
