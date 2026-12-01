/**
 * chat-actions.js — staff actions on chat messages that must leave a trace (message-section Phase 1).
 *
 *  - Deleting a message moves a full copy into `message_deletions` (who / when / why) in the same
 *    statement that removes it from `messages`.
 *  - A send that failed is stored as a visible 'failed' row (error kept in metadata), so the chat
 *    shows ❌ with a retry button instead of a single tick. The old code stored `error: <text>` in a
 *    VARCHAR(30) status column, which failed for most error texts, so the failure was not stored at all.
 */
'use strict';

const { query } = require('../database/db-pg');
const { looksLikeGroupKey } = require('./source-policy');

const ARCHIVE_SQL = (where) => `
    WITH del AS (DELETE FROM messages WHERE ${where} RETURNING *)
    INSERT INTO message_deletions (message_id, number, whatsapp_id, message, reason, deleted_by)
    SELECT del.id, del.number, del.whatsapp_id, to_jsonb(del), $2, $3 FROM del
    RETURNING message_id, number, whatsapp_id`;

/** Deletes one message by id and keeps an audit copy. @returns {Promise<object|null>} archived row or null */
const archiveDeleteById = async (id, { reason = 'delete', userId = null } = {}) => {
    const res = await query(ARCHIVE_SQL('id = $1'), [id, reason, userId ? String(userId) : null]);
    return res.rows[0] || null;
};

/** Deletes one message by WhatsApp id and keeps an audit copy. */
const archiveDeleteByWhatsappId = async (whatsappId, { reason = 'delete', userId = null } = {}) => {
    const res = await query(ARCHIVE_SQL('whatsapp_id = $1'), [whatsappId, reason, userId ? String(userId) : null]);
    return res.rows[0] || null;
};

/** Deletes many messages by id from the dashboard log only (not on WhatsApp), keeping audit copies. */
const archiveDeleteByIds = async (ids, { reason = 'bulk_delete', userId = null } = {}) => {
    const clean = (Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0);
    if (clean.length === 0) return [];
    const res = await query(ARCHIVE_SQL('id = ANY($1::int[])'), [clean, reason, userId ? String(userId) : null]);
    return res.rows;
};

/**
 * Removes a failed send that staff are re-sending (only a failed, never-sent row of ours).
 * @returns {Promise<boolean>} true when a row was removed
 */
const removeFailedForRetry = async (id, userId = null) => {
    const n = parseInt(id, 10);
    if (!Number.isInteger(n) || n <= 0) return false;
    const res = await query(
        ARCHIVE_SQL("id = $1 AND type = 'sent' AND status = 'failed' AND whatsapp_id IS NULL"),
        [n, 'retry', userId ? String(userId) : null]
    );
    return res.rows.length > 0;
};

const ERROR_MAX = 500;

/**
 * Stores (or updates, for the same correlation id) a failed outgoing message.
 * Group chats and non-numbers are not stored (their sends are reported to the UI only).
 * @returns {Promise<{ id: number, timestamp: string }|null>}
 */
const storeFailedSend = async ({ number, text = null, mediaPath = null, mediaType = null, error, correlationId = null, campaignId = null }) => {
    const key = String(number || '');
    if (!/^\d{6,}$/.test(key) || looksLikeGroupKey(key)) return null;
    const hasText = text && String(text).trim() !== '';
    if (!hasText && !mediaPath) return null;
    const errorText = String(error || 'Unknown error').slice(0, ERROR_MAX);

    if (correlationId) {
        const upd = await query(
            `UPDATE messages SET status = 'failed', metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('error', $2::text)
              WHERE correlation_id = $1 AND type = 'sent' AND whatsapp_id IS NULL
              RETURNING id, timestamp`,
            [correlationId, errorText]
        );
        if (upd.rows[0]) return upd.rows[0];
    }
    const res = await query(
        `INSERT INTO messages (number, text, timestamp, status, type, media_path, media_type, metadata, campaign_id, correlation_id)
         VALUES ($1, $2, NOW(), 'failed', 'sent', $3, $4, jsonb_build_object('error', $5::text), $6, $7)
         RETURNING id, timestamp`,
        [key, hasText ? text : null, mediaPath, mediaType, errorText, campaignId, correlationId]
    );
    return res.rows[0];
};

/** A client-chosen correlation id: short, url-safe, or nothing. */
const cleanCorrelationId = (value) => {
    const s = typeof value === 'string' ? value.trim() : '';
    return /^[A-Za-z0-9_-]{8,64}$/.test(s) ? s : null;
};

module.exports = {
    archiveDeleteById,
    archiveDeleteByWhatsappId,
    archiveDeleteByIds,
    removeFailedForRetry,
    storeFailedSend,
    cleanCorrelationId,
};
