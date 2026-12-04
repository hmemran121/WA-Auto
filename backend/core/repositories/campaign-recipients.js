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
    hot_leads: "r.replied_at IS NOT NULL OR r.status IN ('sent','delivered','read') AND EXISTS (SELECT 1 FROM orders o WHERE o.customer_number = r.phone AND o.created_at >= r.sent_at AND o.created_at <= r.sent_at + interval '14 days')",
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

/**
 * Every recipient of a campaign as a CSV document (same columns as `list`), honouring the same
 * FILTERS. Pages at 5000 so a huge campaign is never one query. Returns the full text.
 */
const csv = async (campaignId, filter = null, ctx) => {
    const header = ['name', 'phone', 'status', 'skip_reason', 'error', 'sent_at', 'delivered_at', 'read_at', 'replied_at', 'reply_count', 'first_reply', 'opted_out_at', 'tags'];
    const esc = (v) => {
        if (v === null || v === undefined) return '';
        const s = Array.isArray(v) ? v.join('; ') : String(v);
        return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [header.join(',')];
    for (let offset = 0; offset < 200000; offset += 5000) {
        const page = await list(campaignId, { filter: filter || null, limit: 5000, offset }, ctx);
        for (const r of page) {
            lines.push([r.name, r.phone, r.status, r.skip_reason, r.error, r.sent_at, r.delivered_at, r.read_at, r.replied_at, r.reply_count, r.first_reply, r.opted_out_at, r.tags].map(esc).join(','));
        }
        if (page.length < 5000) break;
    }
    return lines.join('\r\n') + '\r\n';
};

/**
 * Orders attributed to a campaign: every order from a recipient whose number placed it inside the
 * window after the campaign's first send. `windowDays` is capped at 30. Returns the totals and the
 * top 50 recipients by order value.
 */
const revenue = async (campaignId, windowDays = 7, ctx) => {
    const days = Math.max(1, Math.min(parseInt(windowDays, 10) || 7, 30));
    const rows = await many(
        `WITH base AS (
            SELECT r.id, r.phone, coalesce(c.name, r.name) AS name, r.sent_at
               FROM campaign_recipients r
               LEFT JOIN LATERAL (SELECT name FROM customers WHERE number = r.phone LIMIT 1) c ON true
              WHERE r.campaign_id = $1 AND r.status IN ('sent', 'delivered', 'read')
        )
        SELECT base.phone, base.name,
               count(o.id)::int AS orders_count,
               coalesce(sum(o.amount_paid), 0) AS amount_paid,
               coalesce(sum(o.total_amount::numeric), 0) AS order_total
           FROM base
           LEFT JOIN orders o
                 ON o.customer_number = base.phone
                AND o.status <> 'cancelled'
                AND o.created_at >= base.sent_at
                AND o.created_at <= base.sent_at + ( ($2 || ' days')::interval )
          GROUP BY base.id, base.phone, base.name
          ORDER BY amount_paid DESC
          LIMIT 50`,
        [parseInt(campaignId, 10), String(days)],
        ctx,
    );

    const byRecipient = rows.map((r) => ({
        phone: r.phone,
        name: r.name,
        ordersCount: Number(r.orders_count) || 0,
        amount: Number(r.amount_paid || 0),
        orderTotal: Number(r.order_total || 0),
    }));
    const revenueTotal = byRecipient.reduce((s, r) => s + r.amount, 0);
    const ordersCount = byRecipient.reduce((s, r) => s + r.ordersCount, 0);
    return { revenueTotal: revenueTotal.toFixed(2), ordersCount, windowDays: days, byRecipient };
};

/**
 * The campaign's hottest leads, top 25: recipients who ordered after the message beat those who
 * just replied, and within a tier we rank by engagement score then reply count. `hot` is
 * 'ordered', 'replied' or 'engaged'.
 */
const hotLeads = async (campaignId, ctx) => {
    const rows = await many(
        `SELECT r.phone, coalesce(c.name, r.name) AS name, c.engagement_score,
                CASE WHEN o.ordered THEN 'ordered' ELSE CASE WHEN r.replied_at IS NOT NULL THEN 'replied' ELSE 'engaged' END END AS hot,
                o.ordered_amount
           FROM campaign_recipients r
           LEFT JOIN LATERAL (
               SELECT name, engagement_score FROM customers WHERE number = r.phone LIMIT 1
           ) c ON true
           LEFT JOIN LATERAL (
               SELECT (count(*) > 0) AS ordered, coalesce(sum(amount_paid), 0) AS ordered_amount
                 FROM orders
                WHERE customer_number = r.phone
                  AND status <> 'cancelled'
                  AND created_at >= r.sent_at
                  AND created_at <= r.sent_at + interval '14 days'
           ) o ON r.sent_at IS NOT NULL
          WHERE r.campaign_id = $1
            AND (o.ordered OR r.replied_at IS NOT NULL OR r.status IN ('sent', 'delivered', 'read'))
          ORDER BY o.ordered DESC NULLS LAST, o.ordered_amount DESC NULLS LAST, r.replied_at DESC NULLS LAST,
                   c.engagement_score DESC NULLS LAST, r.reply_count DESC
          LIMIT 25`,
        [parseInt(campaignId, 10)],
        ctx,
    );
    return rows.map((r) => ({
        phone: r.phone,
        name: r.name,
        hot: r.hot,
        engagement: r.engagement_score,
        orderAmount: Number(r.ordered_amount) || null,
    }));
};

/** Phones of a campaign whose send FAILED (not unconfirmed / skipped): the candidates for a retry. */
const failedPhones = async (campaignId, ctx) => {
    const cid = parseInt(campaignId, 10);
    if (!Number.isInteger(cid)) return [];
    return (await many(`SELECT phone FROM campaign_recipients WHERE campaign_id = $1 AND status = 'failed'`, [cid], ctx)).map((r) => r.phone);
};

module.exports = { failedPhones, recordOutcome, markAck, recordReply, markOptOut, summary, list, csv, revenue, hotLeads, FILTERS, REPLY_WINDOW_DAYS, STATUSES };
