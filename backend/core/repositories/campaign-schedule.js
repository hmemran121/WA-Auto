'use strict';
/**
 * Campaign scheduling data (2026-12-04): recurring series, the calendar, best reply hours, and what else is
 * planned around a campaign's start (for the planner's warnings). PostgreSQL only.
 */
const { one, many, changes } = require('./base');

const SERIES_COLUMNS_MISSING = /column .*(recurrence|series_id|series_index).* does not exist/i;
/** True when the recurrence migration (1766275200000) has not been applied yet. */
const isMissingRecurrence = (e) => SERIES_COLUMNS_MISSING.test(String(e && e.message));

/** Makes a campaign the first occurrence of a series with this rule (null rule = stop repeating). */
const setRecurrence = (id, rule, ctx) => changes(
    `UPDATE campaigns
        SET recurrence = $2::jsonb,
            series_id = CASE WHEN $2::jsonb IS NULL THEN series_id ELSE coalesce(series_id, id) END,
            series_index = CASE WHEN $2::jsonb IS NULL THEN series_index ELSE coalesce(series_index, 0) END
      WHERE id = $1`,
    [parseInt(id, 10), rule ? JSON.stringify(rule) : null],
    ctx,
);

/**
 * Creates the next occurrence of a series (a pending copy at `nextAt`). Safe to call twice: the unique
 * (series_id, series_index) index keeps one. Returns the new id, or null when it already existed.
 */
const createNextOccurrence = async (campaign, nextAt, ctx) => {
    const row = await one(
        `INSERT INTO campaigns (tenant_id, name, message, type, target_type, target_id, target_name, scheduled_at,
                                status, total_recipients, template_id, delaymin, delaymax, delay_min, delay_max,
                                execution_windows, respect_execution_windows, attachments, policy, followup_sequence_id,
                                recurrence, series_id, series_index, created_at)
         SELECT tenant_id, name, message, type, target_type, target_id, target_name, $2,
                'pending', total_recipients, template_id, delaymin, delaymax, delay_min, delay_max,
                execution_windows, respect_execution_windows, attachments, policy, followup_sequence_id,
                recurrence, coalesce(series_id, id), coalesce(series_index, 0) + 1, now()
           FROM campaigns WHERE id = $1 AND recurrence IS NOT NULL
         ON CONFLICT (series_id, series_index) WHERE series_id IS NOT NULL DO NOTHING
         RETURNING id`,
        [parseInt(campaign.id, 10), new Date(nextAt).toISOString()],
        ctx,
    );
    return row ? row.id : null;
};

/**
 * Stops a series: no more repeats, and (cancelPending) its waiting occurrences are cancelled.
 * Returns { stopped, cancelled }.
 */
const stopSeries = async (seriesId, { cancelPending = true } = {}, ctx) => {
    const sid = parseInt(seriesId, 10);
    const stopped = await changes('UPDATE campaigns SET recurrence = NULL WHERE coalesce(series_id, id) = $1 AND recurrence IS NOT NULL', [sid], ctx);
    const cancelled = cancelPending
        ? await changes(`UPDATE campaigns SET status = 'cancelled' WHERE series_id = $1 AND status = 'pending' AND coalesce(series_index, 0) > 0`, [sid], ctx)
        : 0;
    return { stopped, cancelled };
};

/** Campaigns planned or run between two dates (scheduled time, or creation for "send now" ones). */
const calendar = async (from, to, ctx) => {
    try {
        return await many(
            `SELECT id, name, type, status, target_type, target_name, total_recipients, sent_count, fail_count,
                    coalesce(scheduled_at, created_at) AS at, scheduled_at, recurrence, series_id, series_index
               FROM campaigns
              WHERE coalesce(scheduled_at, created_at) BETWEEN $1 AND $2
                AND parent_campaign_id IS NULL
              ORDER BY coalesce(scheduled_at, created_at) ASC
              LIMIT 1000`,
            [new Date(from).toISOString(), new Date(to).toISOString()], ctx,
        );
    } catch (e) {
        if (!isMissingRecurrence(e)) throw e;
        return many(
            `SELECT id, name, type, status, target_type, target_name, total_recipients, sent_count, fail_count,
                    coalesce(scheduled_at, created_at) AS at, scheduled_at, NULL::jsonb AS recurrence, NULL::int AS series_id, NULL::int AS series_index
               FROM campaigns WHERE coalesce(scheduled_at, created_at) BETWEEN $1 AND $2 AND parent_campaign_id IS NULL
              ORDER BY at ASC LIMIT 1000`,
            [new Date(from).toISOString(), new Date(to).toISOString()], ctx,
        );
    }
};

/** The latest occurrence of each repeating series that is still waiting (to project the next dates). */
const repeatingSeries = async (ctx) => {
    try {
        return await many(
            `SELECT DISTINCT ON (coalesce(series_id, id)) id, name, scheduled_at, recurrence, coalesce(series_id, id) AS series_id,
                    coalesce(series_index, 0) AS series_index,
                    (SELECT s.scheduled_at FROM campaigns s WHERE s.id = coalesce(c.series_id, c.id)) AS anchor_at,
                    target_name, total_recipients
               FROM campaigns c
              WHERE recurrence IS NOT NULL AND status IN ('pending', 'running', 'paused', 'completed', 'failed')
              ORDER BY coalesce(series_id, id), coalesce(series_index, 0) DESC`,
            [], ctx,
        );
    } catch (e) {
        if (isMissingRecurrence(e)) return [];
        throw e;
    }
};

/** Scheduled campaigns waiting to start between two dates (other than `exceptId`). */
const pendingBetween = (from, to, exceptId = null, ctx) => many(
    `SELECT id, name, scheduled_at, total_recipients FROM campaigns
      WHERE status = 'pending' AND type = 'scheduled' AND scheduled_at BETWEEN $1 AND $2
        AND ($3::int IS NULL OR id <> $3::int)
      ORDER BY scheduled_at ASC LIMIT 20`,
    [new Date(from).toISOString(), new Date(to).toISOString(), exceptId ? parseInt(exceptId, 10) : null], ctx,
);

/**
 * Reply and read rates by local hour of sending (last `days` days of campaign sends).
 * Returns [{ hour, sends, reads, replies }] for hours with sends.
 */
const hourStats = (offsetMinutes = 0, days = 90, ctx) => many(
    `SELECT extract(hour FROM (r.sent_at + make_interval(mins => $1)) AT TIME ZONE 'UTC')::int AS hour,
            count(*)::int AS sends, count(r.read_at)::int AS reads, count(r.replied_at)::int AS replies
       FROM campaign_recipients r
      WHERE r.sent_at IS NOT NULL AND r.sent_at >= now() - make_interval(days => $2)
      GROUP BY 1 ORDER BY 1`,
    [parseInt(offsetMinutes, 10) || 0, Math.min(365, Math.max(7, parseInt(days, 10) || 90))], ctx,
);

/** Most characters one live/pending message edit may have (WhatsApp's own limit is far higher; this stops junk). */
const MAX_MESSAGE_CHARS = 4096;

/**
 * Edits a WAITING campaign (pending or paused): message and/or start time. Used by the countdown popup.
 * Returns { success } or { success: false, reason, error }: reason 'invalid' for bad input (the route answers 400),
 * 'not_waiting' when the campaign is gone or already running (409).
 */
const updatePending = async (id, { message, scheduled_at } = {}, ctx) => {
    const sets = []; const params = [parseInt(id, 10)];
    if (!Number.isFinite(params[0])) return { success: false, reason: 'invalid', error: 'Invalid campaign id' };
    if (message !== undefined) {
        if (typeof message !== 'string' || !message.trim()) return { success: false, reason: 'invalid', error: 'Message cannot be empty' };
        if (message.length > MAX_MESSAGE_CHARS) return { success: false, reason: 'invalid', error: `Message is longer than ${MAX_MESSAGE_CHARS} characters` };
        params.push(message); sets.push(`message = $${params.length}`);
    }
    if (scheduled_at !== undefined) {
        const at = new Date(scheduled_at);
        if (Number.isNaN(at.getTime())) return { success: false, reason: 'invalid', error: 'Invalid start time' };
        // F2 (2026-12-09): like create; a past start would make the scheduler start it at the next tick
        if (at.getTime() <= Date.now()) return { success: false, reason: 'invalid', error: 'Start time must be in the future' };
        params.push(at.toISOString()); sets.push(`scheduled_at = $${params.length}`);
    }
    if (!sets.length) return { success: false, reason: 'invalid', error: 'Nothing to update' };
    const n = await changes(
        `UPDATE campaigns SET ${sets.join(', ')} WHERE id = $1 AND status IN ('pending', 'paused')`, params, ctx);
    return n ? { success: true } : { success: false, reason: 'not_waiting', error: 'Campaign not found or already running' };
};

/** Two waiting campaigns closer than this get the countdown's overlap warning (same value in the popup). */
const OVERLAP_GAP_MS = 5 * 60 * 1000;

/**
 * First start time at or after `startMs` that is at least `gapMs` away from every time in `otherStartsMs`.
 * Pure. Walking the other starts in order and jumping to `other + gap` whenever one is too close never
 * lands back near an earlier one, so one pass is enough.
 */
const firstFreeStart = (startMs, otherStartsMs, gapMs = OVERLAP_GAP_MS) => {
    let t = startMs;
    for (const o of [...otherStartsMs].sort((a, b) => a - b)) {
        if (Math.abs(t - o) < gapMs) t = o + gapMs;
    }
    return t;
};

/**
 * Countdown overlap button (F3, 2026-12-09): moves a waiting campaign (pending or paused) to the first start
 * time at least OVERLAP_GAP_MS away from every other pending scheduled campaign. Adding a flat 5 min used to
 * swap which campaign came first without ever clearing the warning.
 * Returns { success: true, moved, scheduled_at } or { success: false, error }.
 */
const clearOverlap = async (id, ctx) => {
    const cid = parseInt(id, 10);
    if (!Number.isFinite(cid)) return { success: false, reason: 'invalid', error: 'Invalid campaign id' };
    const row = await one(`SELECT scheduled_at FROM campaigns WHERE id = $1 AND status IN ('pending', 'paused')`, [cid], ctx);
    if (!row || !row.scheduled_at) return { success: false, reason: 'not_waiting', error: 'Campaign not found or already running' };
    const start = new Date(row.scheduled_at).getTime();
    const others = await many(
        `SELECT scheduled_at FROM campaigns
          WHERE status = 'pending' AND type = 'scheduled' AND id <> $1 AND scheduled_at > $2
          ORDER BY scheduled_at ASC LIMIT 500`,
        [cid, new Date(start - OVERLAP_GAP_MS).toISOString()], ctx,
    );
    const next = firstFreeStart(start, others.map((o) => new Date(o.scheduled_at).getTime()));
    const at = new Date(next).toISOString();
    if (next === start) return { success: true, moved: false, scheduled_at: at };
    const saved = await updatePending(cid, { scheduled_at: at }, ctx);
    return saved.success ? { success: true, moved: true, scheduled_at: at } : saved;
};

/**
 * Saves a live edit of a RUNNING campaign's message: the campaign row (reports, re-runs) and the saved
 * execution (so a server restart continues with the new text). Returns true when the campaign row changed.
 */
const saveLiveMessage = async (id, message, ctx) => {
    const n = await changes('UPDATE campaigns SET message = $2 WHERE id = $1', [parseInt(id, 10), message], ctx);
    await changes(
        `UPDATE active_executions SET payload = jsonb_set(coalesce(payload, '{}'::jsonb), '{message}', to_jsonb($2::text))
          WHERE id = $1`, [String(id), message], ctx);
    return n > 0;
};

module.exports = {
    isMissingRecurrence, setRecurrence, createNextOccurrence, stopSeries, calendar, repeatingSeries, pendingBetween, hourStats,
    updatePending, saveLiveMessage, MAX_MESSAGE_CHARS, OVERLAP_GAP_MS, firstFreeStart, clearOverlap,
};
