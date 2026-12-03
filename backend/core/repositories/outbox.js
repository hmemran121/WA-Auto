'use strict';
/**
 * Outbox (outgoing_queue): messages the hub sends through the WhatsApp worker with retries
 * (workers/outbox-dispatcher.js sends, socket/handlers/outgoing.js settles). Ported from db.js in B-4.3
 * with the same names and result shapes; db.js re-exports these.
 * options / metadata / media_payload are jsonb: they come back as objects.
 */
const { one, many, changes } = require('./base');

/** Queues a message; media and options are stored as JSON. Resolves { id }. */
const addOutgoingQueue = async (chatId, text, mediaPayload = null, options = {}, metadata = {}, ctx) => {
    const row = await one(
        'INSERT INTO outgoing_queue (chat_id, text, media_payload, options, metadata) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [chatId, text, mediaPayload ? JSON.stringify(mediaPayload) : null, JSON.stringify(options), JSON.stringify(metadata)],
        ctx,
    );
    return { id: row ? row.id : null };
};

/**
 * Pending messages, plus failed ones whose backoff has passed (try 2 after 30 s, try 3 after 90 s;
 * no automatic retry after 3), oldest first.
 */
const getPendingFromOutbox = async (limit = 10, ctx) => many(
    `SELECT * FROM outgoing_queue
     WHERE status = 'pending'
        OR (status = 'failed' AND retry_count < 3 AND (
               (retry_count = 1 AND updated_at <= now() - interval '30 seconds')
            OR (retry_count = 2 AND updated_at <= now() - interval '90 seconds')))
     ORDER BY id ASC LIMIT $1`,
    [limit],
    ctx,
);

/** A failure counts one try, or 5 when permanent (e.g. the number is not on WhatsApp): no more retries. */
const updateOutboxStatus = async (id, status, error = null, isPermanent = false, ctx) => {
    if (status === 'failed') {
        return { changes: await changes(
            'UPDATE outgoing_queue SET status = $1, last_error = $2, retry_count = retry_count + $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4',
            [status, error, isPermanent ? 5 : 1, id],
            ctx,
        ) };
    }
    return { changes: await changes(
        'UPDATE outgoing_queue SET status = $1, last_error = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $3',
        [status, error, id],
        ctx,
    ) };
};

const deleteFromOutbox = async (id, ctx) => ({ changes: await changes('DELETE FROM outgoing_queue WHERE id = $1', [id], ctx) });

/** 'sending' -> 'pending': all of them (startup), or those stuck longer than timeoutMinutes. */
const resetStaleOutbox = async (timeoutMinutes = 0, ctx) => {
    if (timeoutMinutes > 0) {
        return { changes: await changes(
            "UPDATE outgoing_queue SET status = 'pending' WHERE status = 'sending' AND updated_at <= now() - $1 * interval '1 minute'",
            [timeoutMinutes],
            ctx,
        ) };
    }
    return { changes: await changes("UPDATE outgoing_queue SET status = 'pending' WHERE status = 'sending'", [], ctx) };
};

module.exports = { addOutgoingQueue, getPendingFromOutbox, updateOutboxStatus, deleteFromOutbox, resetStaleOutbox };
