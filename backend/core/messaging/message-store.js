/**
 * message-store.js — order-independent storage of OUTGOING WhatsApp messages (Phase A-7).
 *
 * Three worker events describe the same sent message, in any order:
 *   service_outgoing_message_created  (WhatsApp's message_create: real id + body, fires immediately)
 *   service_message_result            (our send finished: real id + media/campaign/template context)
 *   service_message_ack               (sent / delivered / read updates)
 *
 * Rules:
 *  - One row per WhatsApp message id (UNIQUE index). Whichever event comes first creates the row;
 *    later events only ENRICH it (COALESCE) and can only move the status FORWARD
 *    (message_status_rank() in the DB).
 *  - An ACK that arrives before its row exists is buffered and applied when the row is created.
 *  - No more "attach this id to the latest row of that number": that heuristic bound real ids to
 *    older rows (e.g. a failed send), after which the new message was never stored.
 *  - The worker's synthetic 'WA_SENT_<ts>' ids (when it could not read the real id) are matched to the
 *    real row only by exact number + exact text within 2 minutes.
 */
'use strict';

const { query } = require('../database/db-pg');
const { hasColumn } = require('../database/schema-cache');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SENT_VIA = ['staff', 'ai', 'campaign', 'phone', 'system'];

/**
 * Who sent it (response-time report). A known source (staff / ai / campaign / system) wins over
 * 'phone' (WhatsApp's message_create, which fires for every send and may arrive first); the first
 * known user stays. No-op before the migration that adds the columns.
 */
const attributeSent = async (id, sentBy, sentVia) => {
    const by = sentBy && UUID_RE.test(String(sentBy)) ? String(sentBy) : null;
    const via = SENT_VIA.includes(sentVia) ? sentVia : null;
    if (!id || (!by && !via) || !(await hasColumn('messages', 'sent_via'))) return;
    await query(
        `UPDATE messages SET sent_by = COALESCE(sent_by, $2::uuid),
                sent_via = CASE WHEN $3::text IS NOT NULL AND (sent_via IS NULL OR (sent_via = 'phone' AND $3::text <> 'phone'))
                                THEN $3::text ELSE sent_via END
          WHERE id = $1`,
        [id, by, via]
    );
};

const STATUS_FROM_ACK = (ack) => {
    const n = Number(ack);
    if (n === -1) return 'failed';
    if (n >= 4) return 'played';
    if (n === 3) return 'read';
    if (n === 2) return 'delivered';
    return 'sent';
};

const isSyntheticId = (id) => typeof id === 'string' && id.startsWith('WA_SENT_');

// ── Buffer for ACKs that arrive before their message row exists ─────────────────────────────
const PENDING_ACK_TTL_MS = 5 * 60 * 1000;
const PENDING_ACK_MAX = 5000;
const pendingAcks = new Map(); // whatsappId -> { status, at }

const STATUS_ORDER = ['received', 'pending', 'in_flight', 'queued', 'unknown', 'sent', 'failed', 'delivered', 'read', 'played'];
const jsRank = (s) => {
    if (!s) return 0;
    if (s.startsWith('error')) return STATUS_ORDER.indexOf('failed');
    const i = STATUS_ORDER.indexOf(s);
    return i < 0 ? 0 : i;
};

const bufferAck = (whatsappId, status) => {
    if (!whatsappId) return;
    const prev = pendingAcks.get(whatsappId);
    if (!prev || jsRank(status) > jsRank(prev.status)) pendingAcks.set(whatsappId, { status, at: Date.now() });
    if (pendingAcks.size > PENDING_ACK_MAX) {
        const cutoff = Date.now() - PENDING_ACK_TTL_MS;
        for (const [k, v] of pendingAcks) if (v.at < cutoff) pendingAcks.delete(k);
        while (pendingAcks.size > PENDING_ACK_MAX) pendingAcks.delete(pendingAcks.keys().next().value);
    }
};

/** Removes and returns a buffered ACK status for this id (if still fresh). */
const takeBufferedAck = (whatsappId) => {
    const v = pendingAcks.get(whatsappId);
    if (!v) return null;
    pendingAcks.delete(whatsappId);
    return Date.now() - v.at <= PENDING_ACK_TTL_MS ? v.status : null;
};

// ── Writes ──────────────────────────────────────────────────────────────────────────────────

/**
 * Inserts or enriches the row for a sent message, keyed by its WhatsApp id.
 * @returns {Promise<{ id: number, status: string, inserted: boolean, whatsappId: string }>}
 */
const upsertSentMessage = async ({
    whatsappId, number, text = null, status = 'sent', timestamp = null,
    mediaPath = null, mediaType = null, quotedMsg = null, metadata = null,
    campaignId = null, correlationId = null, sentBy = null, sentVia = null,
}) => {
    if (!whatsappId || !number) throw new Error('upsertSentMessage requires whatsappId and number');

    // A buffered ACK may already know a later status
    const buffered = takeBufferedAck(whatsappId);
    const effectiveStatus = buffered && jsRank(buffered) > jsRank(status) ? buffered : status;
    const cleanText = text === undefined || text === '' ? null : text;

    // Synthetic id from the worker: prefer an existing real row with the same number + text (2 min)
    if (isSyntheticId(whatsappId) && cleanText) {
        const twin = await query(
            `SELECT id FROM messages
             WHERE number = $1 AND type = 'sent' AND text = $2 AND whatsapp_id IS NOT NULL
               AND whatsapp_id NOT LIKE 'WA_SENT_%' AND timestamp > NOW() - INTERVAL '2 minutes'
             ORDER BY id DESC LIMIT 1`,
            [number, cleanText]
        );
        if (twin.rows[0]) {
            const res = await query(
                `UPDATE messages SET
                    media_path = COALESCE($2, media_path), media_type = COALESCE($3, media_type),
                    quoted_msg_body = COALESCE($4, quoted_msg_body), metadata = COALESCE($5::jsonb, metadata),
                    campaign_id = COALESCE($6, campaign_id), correlation_id = COALESCE($7, correlation_id)
                 WHERE id = $1 RETURNING id, status, whatsapp_id`,
                [twin.rows[0].id, mediaPath, mediaType, quotedMsg, metadata, campaignId, correlationId]
            );
            await attributeSent(res.rows[0].id, sentBy, sentVia);
            return { id: res.rows[0].id, status: res.rows[0].status, inserted: false, whatsappId: res.rows[0].whatsapp_id };
        }
    }

    // Real id arriving after a synthetic-id row for the same send: adopt that row
    if (!isSyntheticId(whatsappId) && cleanText) {
        await query(
            `UPDATE messages SET whatsapp_id = $1
             WHERE id = (
                SELECT id FROM messages
                WHERE number = $2 AND type = 'sent' AND text = $3 AND whatsapp_id LIKE 'WA_SENT_%'
                  AND timestamp > NOW() - INTERVAL '2 minutes'
                ORDER BY id DESC LIMIT 1)
               AND NOT EXISTS (SELECT 1 FROM messages WHERE whatsapp_id = $1)`,
            [whatsappId, number, cleanText]
        );
    }

    const res = await query(
        `INSERT INTO messages (number, text, timestamp, status, type, whatsapp_id, media_path, media_type,
                               quoted_msg_body, metadata, campaign_id, correlation_id)
         VALUES ($1, $2, COALESCE($3::timestamptz, NOW()), $4, 'sent', $5, $6, $7, $8, $9::jsonb, $10, $11)
         ON CONFLICT (whatsapp_id) WHERE whatsapp_id IS NOT NULL DO UPDATE SET
            text            = COALESCE(messages.text, EXCLUDED.text),
            media_path      = COALESCE(EXCLUDED.media_path, messages.media_path),
            media_type      = COALESCE(EXCLUDED.media_type, messages.media_type),
            quoted_msg_body = COALESCE(EXCLUDED.quoted_msg_body, messages.quoted_msg_body),
            metadata        = COALESCE(EXCLUDED.metadata, messages.metadata),
            campaign_id     = COALESCE(EXCLUDED.campaign_id, messages.campaign_id),
            correlation_id  = COALESCE(messages.correlation_id, EXCLUDED.correlation_id),
            status = CASE WHEN message_status_rank(EXCLUDED.status) > message_status_rank(messages.status)
                          THEN EXCLUDED.status ELSE messages.status END
         RETURNING id, status, whatsapp_id, (xmax = 0) AS inserted`,
        [number, cleanText, timestamp, effectiveStatus, whatsappId, mediaPath, mediaType, quotedMsg,
            metadata === null || metadata === undefined ? null : (typeof metadata === 'string' ? metadata : JSON.stringify(metadata)),
            campaignId, correlationId]
    );
    const row = res.rows[0];
    await attributeSent(row.id, sentBy, sentVia);
    return { id: row.id, status: row.status, inserted: row.inserted, whatsappId: row.whatsapp_id };
};

/**
 * Applies an ACK. Exact id match only; the status can only move forward.
 * If no row exists yet, the ACK is buffered for upsertSentMessage().
 * @returns {Promise<{ id: number|null, status: string, changed: boolean, buffered: boolean }>}
 */
const applyAck = async (whatsappId, ack) => {
    const status = STATUS_FROM_ACK(ack);
    if (!whatsappId) return { id: null, status, changed: false, buffered: false };

    const updated = await query(
        `UPDATE messages SET status = $2
         WHERE whatsapp_id = $1 AND message_status_rank($2) > message_status_rank(status)
         RETURNING id`,
        [whatsappId, status]
    );
    if (updated.rows[0]) return { id: updated.rows[0].id, status, changed: true, buffered: false };

    const exists = await query('SELECT id, status FROM messages WHERE whatsapp_id = $1', [whatsappId]);
    if (exists.rows[0]) return { id: exists.rows[0].id, status: exists.rows[0].status, changed: false, buffered: false };

    bufferAck(whatsappId, status);
    return { id: null, status, changed: false, buffered: true };
};

module.exports = {
    STATUS_FROM_ACK,
    upsertSentMessage,
    applyAck,
    // exported for tests
    _pendingAcks: pendingAcks,
};
