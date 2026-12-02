/**
 * chat-sla.js — how fast customers get an answer (message-section Phase 4).
 *
 * A "customer turn" is the first message a customer sends after our last reply (or their first
 * message ever). Its response time = time until our next message in that chat (staff, AI or sent
 * from the phone; campaign messages and failed sends do not count as answers). Direct chats only.
 *
 * Times are wall-clock (nights and weekends included); the report says so.
 */
'use strict';

const { query } = require('../database/db-pg');
const { hasColumn } = require('../database/schema-cache');

const MAX_DAYS = 92;
const WAITING_AFTER_MIN = 30;

const median = (xs) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    const m = Math.floor(s.length / 2);
    return s.length % 2 ? s[m] : Math.round((s[m - 1] + s[m]) / 2);
};
const percentile = (xs, p) => {
    if (!xs.length) return null;
    const s = [...xs].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.ceil((p / 100) * s.length) - 1)];
};
const avg = (xs) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const pct = (n, d) => (d ? Math.round((n / d) * 1000) / 10 : null);

const stats = (secs) => ({
    answered: secs.length,
    medianSec: median(secs),
    avgSec: avg(secs),
    p90Sec: percentile(secs, 90),
    within5m: pct(secs.filter((s) => s <= 300).length, secs.length),
    within15m: pct(secs.filter((s) => s <= 900).length, secs.length),
    within60m: pct(secs.filter((s) => s <= 3600).length, secs.length),
});

/**
 * @param {{ days?: number, tzOffsetMin?: number }} opts  tzOffsetMin = browser offset (e.g. -360 for UTC+6) for per-day buckets
 */
const report = async ({ days = 7, tzOffsetMin = 0 } = {}) => {
    const d = Math.min(Math.max(parseInt(days, 10) || 7, 1), MAX_DAYS);
    const attribution = await hasColumn('messages', 'sent_via');
    const { rows } = await query(
        `WITH m AS (
            SELECT id, number, type, timestamp,
                   lag(type) OVER (PARTITION BY number ORDER BY timestamp, id) AS prev_type
              FROM messages
             WHERE chat_kind = 'direct' AND timestamp >= NOW() - ($1::int + 1) * interval '1 day'
         ), turns AS (
            SELECT id, number, timestamp FROM m
             WHERE type = 'received' AND (prev_type IS NULL OR prev_type <> 'received')
               AND timestamp >= NOW() - $1::int * interval '1 day'
         )
         SELECT t.number, t.timestamp AS asked_at, r.timestamp AS answered_at,
                ${attribution ? 'r.sent_by, r.sent_via, u.name AS agent_name' : 'NULL::uuid AS sent_by, NULL::text AS sent_via, NULL::text AS agent_name'}
           FROM turns t
           LEFT JOIN LATERAL (
                SELECT s.timestamp${attribution ? ', s.sent_by, s.sent_via' : ''} FROM messages s
                 WHERE s.number = t.number AND s.type = 'sent' AND s.timestamp > t.timestamp
                   AND coalesce(s.status, '') <> 'failed'
                   ${attribution ? "AND coalesce(s.sent_via, '') <> 'campaign'" : 'AND s.campaign_id IS NULL'}
                 ORDER BY s.timestamp, s.id LIMIT 1) r ON TRUE
           ${attribution ? 'LEFT JOIN users u ON u.id = r.sent_by' : ''}
          ORDER BY t.timestamp`,
        [d]
    );

    const answeredSecs = [];
    const byResponder = new Map();
    const byDay = new Map();
    let unanswered = 0;
    const offsetMs = (parseInt(tzOffsetMin, 10) || 0) * -60000;
    rows.forEach((r) => {
        const day = new Date(new Date(r.asked_at).getTime() + offsetMs).toISOString().slice(0, 10);
        if (!byDay.has(day)) byDay.set(day, { day, turns: 0, secs: [] });
        const bucket = byDay.get(day);
        bucket.turns += 1;
        if (!r.answered_at) { unanswered += 1; return; }
        const sec = Math.max(0, Math.round((new Date(r.answered_at) - new Date(r.asked_at)) / 1000));
        answeredSecs.push(sec);
        bucket.secs.push(sec);
        const key = r.sent_via === 'staff' && r.sent_by ? `staff:${r.sent_by}` : (r.sent_via || 'unknown');
        if (!byResponder.has(key)) {
            byResponder.set(key, {
                key,
                kind: r.sent_via === 'staff' ? 'staff' : (r.sent_via || 'unknown'),
                userId: r.sent_by || null,
                name: r.agent_name || null,
                secs: [],
            });
        }
        byResponder.get(key).secs.push(sec);
    });

    const waiting = await query(
        `SELECT count(*)::int AS n FROM conversations
          WHERE kind = 'direct' AND last_direction = 'in'
            AND last_message_at < NOW() - $1::int * interval '1 minute'
            AND last_message_at >= NOW() - interval '7 days'`,
        [WAITING_AFTER_MIN]
    );

    return {
        days: d,
        attribution,
        overall: { turns: rows.length, unanswered, ...stats(answeredSecs) },
        waitingNow: { count: waiting.rows[0].n, olderThanMin: WAITING_AFTER_MIN },
        byResponder: [...byResponder.values()]
            .map(({ secs, ...r }) => ({ ...r, ...stats(secs) }))
            .sort((a, b) => b.answered - a.answered),
        byDay: [...byDay.values()].map(({ secs, ...b }) => ({ ...b, answered: secs.length, medianSec: median(secs) })),
    };
};

module.exports = { report, median, percentile, MAX_DAYS };
