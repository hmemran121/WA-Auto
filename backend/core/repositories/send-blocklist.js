'use strict';
/**
 * Send blocklist (send_blocklist): numbers campaigns skip.
 *   opt_out          customer asked to stop (kept until staff removes it)
 *   manual           added by staff
 *   not_on_whatsapp  WhatsApp has no account for it; only blocks for NOT_ON_WA_DAYS, then it is checked again
 * A stronger reason is never replaced by a weaker one (opt_out / manual are not downgraded to not_on_whatsapp).
 */
const { one, many, changes } = require('./base');

const REASONS = ['opt_out', 'not_on_whatsapp', 'manual'];
const NOT_ON_WA_DAYS = 60;

const cleanPhone = (phone) => String(phone || '').replace(/\D/g, '').slice(0, 30);

/** Adds or refreshes a number. Returns the stored row, or null for an empty number. */
const add = async (phone, reason, note = null, ctx) => {
    const p = cleanPhone(phone);
    if (!p) return null;
    if (!REASONS.includes(reason)) throw new Error(`Unknown blocklist reason: ${reason}`);
    return one(
        `INSERT INTO send_blocklist (phone, reason, note) VALUES ($1, $2, $3)
         ON CONFLICT (phone) DO UPDATE SET
             reason = CASE WHEN EXCLUDED.reason = 'not_on_whatsapp' AND send_blocklist.reason <> 'not_on_whatsapp'
                           THEN send_blocklist.reason ELSE EXCLUDED.reason END,
             note = CASE WHEN EXCLUDED.reason = 'not_on_whatsapp' AND send_blocklist.reason <> 'not_on_whatsapp'
                         THEN send_blocklist.note ELSE EXCLUDED.note END,
             updated_at = now()
         RETURNING phone, reason, note, created_at, updated_at`,
        [p, reason, note === null || note === undefined ? null : String(note).slice(0, 500)],
        ctx,
    );
};

/** { reason } when campaigns must skip this number, otherwise null. recheckDays: Settings › Campaign Rules. */
const isBlocked = async (phone, ctx, recheckDays = NOT_ON_WA_DAYS) => {
    const p = cleanPhone(phone);
    if (!p) return null;
    return one(
        `SELECT reason FROM send_blocklist
          WHERE phone = $1
            AND (reason <> 'not_on_whatsapp' OR updated_at > now() - ($2 || ' days')::interval)`,
        [p, String(parseInt(recheckDays, 10) || NOT_ON_WA_DAYS)],
        ctx,
    );
};

/** Newest first; optional reason filter. */
const list = async ({ reason = null, limit = 200, offset = 0 } = {}, ctx) => {
    const lim = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 1000);
    const off = Math.max(parseInt(offset, 10) || 0, 0);
    const where = reason && REASONS.includes(reason) ? 'WHERE b.reason = $3' : '';
    const params = [lim, off];
    if (where) params.push(reason);
    return many(
        `SELECT b.phone, b.reason, b.note, b.created_at, b.updated_at, c.name
           FROM send_blocklist b
           LEFT JOIN LATERAL (SELECT name FROM customers WHERE number = b.phone LIMIT 1) c ON true
           ${where}
          ORDER BY b.updated_at DESC
          LIMIT $1 OFFSET $2`,
        params,
        ctx,
    );
};

/** Counts per reason, e.g. { opt_out: 3, not_on_whatsapp: 120, manual: 0 }. */
const counts = async (ctx) => {
    const rows = await many('SELECT reason, COUNT(*)::int AS n FROM send_blocklist GROUP BY reason', [], ctx);
    const out = { opt_out: 0, not_on_whatsapp: 0, manual: 0 };
    for (const r of rows) out[r.reason] = r.n;
    return out;
};

/** Removes a number; true when a row was deleted. */
const remove = async (phone, ctx) => (await changes('DELETE FROM send_blocklist WHERE phone = $1', [cleanPhone(phone)], ctx)) > 0;

module.exports = { add, isBlocked, list, counts, remove, REASONS, NOT_ON_WA_DAYS };
