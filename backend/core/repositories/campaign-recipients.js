'use strict';
/**
 * Campaign recipients (campaign_recipients): what happened to every number of a campaign.
 *   status       skipped < failed = unconfirmed < sent < delivered < read (only moves forward, except
 *                that a resend may turn failed / unconfirmed / skipped into sent)
 *   times        sent_at, delivered_at, read_at, replied_at (first time only)
 *   reply        first_reply, reply_count; opted_out_at when they replied STOP
 * A reply or opt-out belongs to the newest campaign message the number got in the last REPLY_WINDOW_DAYS.
 */
const { one, many } = require('./base');

const REPLY_WINDOW_DAYS = 7;
const STATUSES = ['skipped', 'failed', 'unconfirmed', 'sent', 'delivered', 'read'];
const RANK_SQL = (col) => `(CASE ${col} WHEN 'read' THEN 5 WHEN 'delivered' THEN 4 WHEN 'sent' THEN 3
    WHEN 'unconfirmed' THEN 2 WHEN 'failed' THEN 2 ELSE 1 END)`;

const cleanPhone = (phone) => String(phone || '').replace(/\D/g, '').slice(0, 30);
const clip = (v, n) => (v === null || v === undefined || v === '' ? null : String(v).slice(0, n));

/**
 * Records the outcome of one send. { campaignId, phone, name, status, skipReason, error, messageId, whatsappId }
 * Returns the row, or null when there is no campaign / phone.
 */
const recordOutcome = async ({ campaignId, phone, name = null, status, skipReason = null, error = null, messageId = null, whatsappId = null }, ctx) => {
    const p = cleanPhone(phone);
    const cid = parseInt(campaignId, 10);
    if (!p || !Number.isInteger(cid)) return null;
    if (!STATUSES.includes(status)) throw new Error(`Unknown campaign recipient status: ${status}`);
    const isSent = ['sent', 'delivered', 'read'].includes(status);
    return one(
        `INSERT INTO campaign_recipients AS r (campaign_id, phone, name, status, skip_reason, error, message_id, whatsapp_id, sent_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CASE WHEN $10 THEN now() END)
         ON CONFLICT (campaign_id, phone) DO UPDATE SET
             status = CASE
                 WHEN ${RANK_SQL('EXCLUDED.status')} >= ${RANK_SQL('r.status')} THEN EXCLUDED.status
                 ELSE r.status END,
             name = coalesce(EXCLUDED.name, r.name),
             skip_reason = CASE WHEN EXCLUDED.status = 'skipped' THEN EXCLUDED.skip_reason
                                WHEN $9 THEN NULL ELSE r.skip_reason END,
             error = CASE WHEN $9 THEN NULL WHEN EXCLUDED.error IS NOT NULL THEN EXCLUDED.error ELSE r.error END,
             message_id = coalesce(EXCLUDED.message_id, r.message_id),
             whatsapp_id = coalesce(EXCLUDED.whatsapp_id, r.whatsapp_id),
             sent_at = coalesce(r.sent_at, EXCLUDED.sent_at),
             updated_at = now()
         RETURNING *`,
        [cid, p, clip(name, 150), status, clip(skipReason, 30), clip(error, 1000),
            Number.isInteger(messageId) ? messageId : (parseInt(messageId, 10) || null), clip(whatsappId, 100), isSent,
            isSent || status === 'unconfirmed'], // an unconfirmed send may have arrived: a reply can still be matched
        ctx,
    );
};

/** A delivery / read receipt for a campaign message (by WhatsApp id). Returns the number of rows changed. */
const markAck = async (whatsappId, status, ctx) => {
    if (!whatsappId) return 0;
    const st = status === 'played' ? 'read' : status;
    if (!['delivered', 'read'].includes(st)) return 0;
    const row = await one(
        `UPDATE campaign_recipients AS r SET
             status = CASE WHEN ${RANK_SQL('$2')} > ${RANK_SQL('r.status')} THEN $2 ELSE r.status END,
             sent_at = coalesce(r.sent_at, now()),
             delivered_at = coalesce(r.delivered_at, now()),
             read_at = CASE WHEN $2 = 'read' THEN coalesce(r.read_at, now()) ELSE r.read_at END,
             updated_at = now()
         WHERE whatsapp_id = $1
         RETURNING id`,
        [whatsappId, st],
        ctx,
    );
    return row ? 1 : 0;
};

const latestSentTo = `
    SELECT id FROM campaign_recipients
     WHERE phone = $1 AND sent_at IS NOT NULL AND sent_at > now() - ($2 || ' days')::interval
     ORDER BY sent_at DESC LIMIT 1`;

/**
 * A customer message: counts as a reply to the newest campaign message they got in the last 7 days.
 * Returns { campaign_id, first } (first = their first reply to it), or null when it is not a campaign reply.
 */
const recordReply = async (phone, text, ctx, windowDays = REPLY_WINDOW_DAYS) => {
    const p = cleanPhone(phone);
    if (!p) return null;
    const row = await one(
        `UPDATE campaign_recipients AS r SET
             replied_at = coalesce(r.replied_at, now()),
             first_reply = coalesce(r.first_reply, $3),
             reply_count = r.reply_count + 1,
             read_at = coalesce(r.read_at, now()),
             delivered_at = coalesce(r.delivered_at, now()),
             status = CASE WHEN r.status IN ('sent', 'delivered', 'unconfirmed') THEN 'read' ELSE r.status END,
             updated_at = now()
         WHERE r.id = (${latestSentTo})
         RETURNING campaign_id, reply_count`,
        [p, String(parseInt(windowDays, 10) || REPLY_WINDOW_DAYS), clip(text, 500)],
        ctx,
    );
    return row ? { campaign_id: row.campaign_id, first: row.reply_count === 1 } : null;
};

/** The customer replied STOP: marks the newest campaign message of the last 7 days. */
const markOptOut = async (phone, ctx, windowDays = REPLY_WINDOW_DAYS) => {
    const p = cleanPhone(phone);
    if (!p) return null;
    return one(
        `UPDATE campaign_recipients AS r SET opted_out_at = coalesce(r.opted_out_at, now()), updated_at = now()
          WHERE r.id = (${latestSentTo}) RETURNING campaign_id`,
        [p, String(parseInt(windowDays, 10) || REPLY_WINDOW_DAYS)],
        ctx,
    );
};

/** Funnel numbers of one campaign. */
const summary = async (campaignId, ctx) => {
    const row = await one(
        `SELECT count(*)::int AS processed,
                count(*) FILTER (WHERE status IN ('sent', 'delivered', 'read'))::int AS sent,
                count(*) FILTER (WHERE status IN ('delivered', 'read'))::int AS delivered,
                count(*) FILTER (WHERE status = 'read')::int AS read,
                count(*) FILTER (WHERE replied_at IS NOT NULL)::int AS replied,
                count(*) FILTER (WHERE status = 'failed')::int AS failed,
                count(*) FILTER (WHERE status = 'unconfirmed')::int AS unconfirmed,
                count(*) FILTER (WHERE status = 'skipped')::int AS skipped,
                count(*) FILTER (WHERE opted_out_at IS NOT NULL)::int AS opted_out
           FROM campaign_recipients WHERE campaign_id = $1`,
        [parseInt(campaignId, 10)],
        ctx,
    );
    return row;
};

const FILTERS = {
    sent: "r.status IN ('sent', 'delivered', 'read')",
    delivered: "r.status IN ('delivered', 'read')",
    read: "r.status = 'read'",
    replied: 'r.replied_at IS NOT NULL',
    read_no_reply: "r.status = 'read' AND r.replied_at IS NULL",
    no_reply: "r.status IN ('sent', 'delivered', 'read') AND r.replied_at IS NULL",
    failed: "r.status = 'failed'",
    unconfirmed: "r.status = 'unconfirmed'",
    skipped: "r.status = 'skipped'",
    opted_out: 'r.opted_out_at IS NOT NULL',
};

/** Recipients of a campaign: replies first (newest), then by latest activity; filter is one of FILTERS' keys. */
const list = async (campaignId, { filter = null, limit = 500, offset = 0 } = {}, ctx) => {
    const lim = Math.min(Math.max(parseInt(limit, 10) || 500, 1), 5000);
    const off = Math.max(parseInt(offset, 10) || 0, 0);
    const where = FILTERS[filter] ? `AND ${FILTERS[filter]}` : '';
    return many(
        `SELECT r.phone, coalesce(c.name, r.name) AS name, r.status, r.skip_reason, r.error,
                r.sent_at, r.delivered_at, r.read_at, r.replied_at, r.first_reply, r.reply_count, r.opted_out_at,
                coalesce(c.tags, '[]'::jsonb) AS tags
           FROM campaign_recipients r
           LEFT JOIN LATERAL (SELECT name, tags FROM customers WHERE number = r.phone LIMIT 1) c ON true
          WHERE r.campaign_id = $1 ${where}
          ORDER BY r.replied_at DESC NULLS LAST, coalesce(r.read_at, r.delivered_at, r.sent_at) DESC NULLS LAST, r.id
          LIMIT $2 OFFSET $3`,
        [parseInt(campaignId, 10), lim, off],
        ctx,
    );
};

module.exports = { recordOutcome, markAck, recordReply, markOptOut, summary, list, FILTERS, REPLY_WINDOW_DAYS, STATUSES };
