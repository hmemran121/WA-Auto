'use strict';
/**
 * Campaigns and active executions (B-4.3): the campaign rows (create, queue, due list, status, pause /
 * resume / cancel / delete), a campaign's messages, and the active-execution rows the engines use to
 * recover after a crash. Ported 1:1 from db.js (same names, same result shapes; db.js re-exports).
 * Recurring series, the calendar and best hours live in campaign-schedule.js; per-recipient tracking in
 * campaign-recipients.js.
 */
const { one, many, changes, withTransaction } = require('./base');
const { campaignAttachments } = require('../messaging/campaign-media');
const { parseJson } = require('../../utils/json');

// ── Campaign rows ───────────────────────────────────────────────────────────

/** A new pending campaign (scheduled, instant or ai). Resolves { id }. */
const createScheduledCampaign = async ({
    name, message, type = 'scheduled', target_type, target_id, target_name, scheduled_at, total_recipients, template_id,
    delayMin, delayMax, execution_windows, respect_execution_windows = 1, attachments = null,
}) => {
    const row = await one(
        `INSERT INTO campaigns (
             name, message, type, target_type, target_id, target_name,
             scheduled_at, total_recipients, template_id, delayMin, delayMax, execution_windows, respect_execution_windows, attachments, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, CURRENT_TIMESTAMP)
         RETURNING id`,
        [
            name, message, type, target_type, String(target_id), target_name || null,
            scheduled_at, total_recipients || 0, template_id || null,
            delayMin || null, delayMax || null,
            JSON.stringify(execution_windows || []),
            respect_execution_windows,
            Array.isArray(attachments) && attachments.length ? JSON.stringify(attachments) : null,
        ],
    );
    return { id: row ? row.id : null };
};

/** Every campaign for the tracker, newest first, with read / replied / skipped counts. */
const getAllCampaigns = () => many(
    `SELECT c.*, t.title AS template_title,
            coalesce(r.read_count, 0) AS read_count, coalesce(r.replied_count, 0) AS replied_count,
            coalesce(r.skipped_count, 0) AS skipped_count
       FROM campaigns c
       LEFT JOIN templates t ON c.template_id = t.id
       LEFT JOIN (
           SELECT campaign_id,
                  count(*) FILTER (WHERE status = 'read')::int AS read_count,
                  count(*) FILTER (WHERE replied_at IS NOT NULL)::int AS replied_count,
                  count(*) FILTER (WHERE status = 'skipped')::int AS skipped_count
             FROM campaign_recipients GROUP BY campaign_id
       ) r ON r.campaign_id = c.id
      ORDER BY c.created_at DESC`,
);

/** One campaign with its template's title and media; `undefined` (not null) when there is none, as before. */
const getScheduledCampaignById = async (id) => (await many(
    `SELECT c.*, t.title AS template_title, t.media_path AS template_media_path, t.media_type AS template_media_type
       FROM campaigns c
       LEFT JOIN templates t ON c.template_id = t.id
      WHERE c.id = $1`,
    [id],
))[0];

/** The scheduled queue (unfinished scheduled campaigns), or every campaign with showAll. Newest id first. */
const getScheduledCampaigns = (showAll = false) => many(
    `SELECT sc.*, t.title AS template_title
       FROM campaigns sc
       LEFT JOIN templates t ON sc.template_id = t.id
      ${showAll ? 'WHERE 1=1' : "WHERE sc.type = 'scheduled' AND sc.status NOT IN ('completed', 'cancelled', 'failed')"}
      ORDER BY sc.id DESC`,
);

/** Pending scheduled campaigns whose start has come, oldest first, with their media resolved. */
const getDueCampaigns = async () => {
    const rows = await many(
        `SELECT sc.*, t.media_path AS template_media_path, t.media_type AS template_media_type
           FROM campaigns sc
           LEFT JOIN templates t ON sc.template_id = t.id
          WHERE sc.status = 'pending' AND sc.type = 'scheduled'
            AND sc.scheduled_at <= $1
          ORDER BY sc.scheduled_at ASC`,
        [new Date().toISOString()],
    );
    // The campaign's own attachments, else its template's media (core/messaging/campaign-media.js)
    return rows.map((row) => {
        const attachments = campaignAttachments(row);
        return {
            ...row,
            media_path: attachments.length > 0 ? attachments[0].url : null,
            media_type: attachments.length > 0 ? (attachments[0].type || null) : null,
            attachments,
        };
    });
};

const updateScheduledCampaignStatus = async (id, status, sentCount = 0, failCount = 0, totalRecipients = null) => {
    const params = [status, sentCount, failCount];
    let sql = 'UPDATE campaigns SET status = $1, sent_count = $2, fail_count = $3';
    if (totalRecipients !== null) {
        params.push(totalRecipients);
        sql += `, total_recipients = $${params.length}`;
    }
    params.push(id);
    sql += ` WHERE id = $${params.length}`;
    return { changes: await changes(sql, params) };
};

/** Adds to the fail count in one statement (safe with concurrent senders). Negative amounts add 0. */
const incrementCampaignFailCount = async (id, incrementAmount) => ({
    success: true,
    changes: await changes('UPDATE campaigns SET fail_count = fail_count + $1 WHERE id = $2', [Math.max(0, incrementAmount), id]),
});

/** Pause (pending → paused, stamps paused_at) or un-pause (→ pending). Only from pending / paused. */
const toggleScheduledCampaignPause = async (id, shouldPause) => ({
    success: (await changes(
        `UPDATE campaigns SET status = $1, paused_at = ${shouldPause ? 'CURRENT_TIMESTAMP' : 'NULL'}
          WHERE id = $2 AND status IN ('pending', 'paused')`,
        [shouldPause ? 'paused' : 'pending', id],
    )) > 0,
});

/**
 * Pause / resume of a RUNNING campaign (F6, 2026-12-09): stamps or clears paused_at and keeps status 'running'
 * (back to 'pending' would make the scheduler start it a second time). Other statuses are left alone.
 */
const setRunningCampaignPaused = async (id, shouldPause) => ({
    success: (await changes(
        `UPDATE campaigns SET paused_at = ${shouldPause ? 'CURRENT_TIMESTAMP' : 'NULL'}
          WHERE id = $1 AND status = 'running'`,
        [id],
    )) > 0,
});

const cancelScheduledCampaign = async (id) => ({
    success: (await changes(`UPDATE campaigns SET status = 'cancelled' WHERE id = $1 AND status IN ('pending', 'running', 'paused')`, [id])) > 0,
});

/**
 * Deletes a finished (cancelled / completed / failed) campaign and its messages in one transaction.
 * As before, the messages are removed even when the campaign itself may not be deleted ({ success: false }).
 */
/**
 * Hard delete of a finished (cancelled / completed / failed) campaign and its messages. Returns { success: true }
 * or { success: false, reason: 'not_found' | 'not_finished' }. F5 (2026-12-09): the messages used to be deleted
 * before the status check, so a refused delete of a running campaign still lost its message records.
 */
const deleteScheduledCampaign = (id) => withTransaction(async (ctx) => {
    const cid = parseInt(id, 10);
    if (!Number.isFinite(cid)) return { success: false, reason: 'not_found' };
    const row = await one('SELECT status FROM campaigns WHERE id = $1 FOR UPDATE', [cid], ctx);
    if (!row) return { success: false, reason: 'not_found' };
    if (!['cancelled', 'completed', 'failed'].includes(row.status)) return { success: false, reason: 'not_finished' };
    await changes('DELETE FROM messages WHERE campaign_id = $1', [cid], ctx);
    await changes('DELETE FROM campaigns WHERE id = $1', [cid], ctx);
    return { success: true };
});

/**
 * Back to pending. A paused campaign's start moves by the pause length; otherwise it starts from now (or its
 * start, if later). Both plus additionalMinutes. The first start is kept in original_scheduled_at.
 */
const resumeScheduledCampaign = async (id, additionalMinutes = 0) => {
    const row = await one('SELECT scheduled_at, paused_at, original_scheduled_at FROM campaigns WHERE id = $1', [id]);
    if (!row) return { success: false, error: 'Campaign not found' };

    const now = new Date();
    const currentScheduled = new Date(row.scheduled_at);
    const originalScheduledAt = row.original_scheduled_at || row.scheduled_at;
    let newScheduledAt;
    if (row.paused_at) {
        const pauseDurationMs = now.getTime() - new Date(row.paused_at).getTime();
        newScheduledAt = new Date(currentScheduled.getTime() + pauseDurationMs + (additionalMinutes * 60000));
    } else {
        newScheduledAt = new Date(Math.max(now.getTime(), currentScheduled.getTime()) + (additionalMinutes * 60000));
    }

    const n = await changes(
        `UPDATE campaigns
            SET status = 'pending', scheduled_at = $1, paused_at = NULL, is_adjusted = 1, original_scheduled_at = $2
          WHERE id = $3`,
        [newScheduledAt.toISOString(), originalScheduledAt, id],
    );
    return { success: n > 0, newScheduledAt: newScheduledAt.toISOString() };
};

// ── A campaign's messages ───────────────────────────────────────────────────

const getCampaignMessages = (campaignId) => many(
    `SELECT m.*, c.name AS "contactName"
       FROM messages m
       LEFT JOIN customers c ON m.number = c.number
      WHERE m.campaign_id = $1
      ORDER BY m.id ASC`,
    [campaignId],
);

/**
 * Records the recipients a cancelled run never reached as 'Cancelled by User' error rows, so Smart Resend
 * can pick them up. Targets are { phone } / { number } objects or plain numbers. One transaction.
 */
const bulkInsertCancelledMessages = async (campaignId, targets, templateId = null) => { // eslint-disable-line no-unused-vars
    if (!targets || targets.length === 0) return { inserted: 0 };
    const numbers = [];
    for (const target of targets) {
        const num = target.phone || target.number || target;
        if (num) numbers.push(num);
    }
    await withTransaction(async (ctx) => {
        for (const num of numbers) {
            await changes(
                `INSERT INTO messages (number, type, timestamp, campaign_id, status, text)
                 VALUES ($1, 'outbound', CURRENT_TIMESTAMP, $2, 'error', 'Cancelled by User')`,
                [num, campaignId],
                ctx,
            );
        }
    });
    return { inserted: numbers.length };
};

/** Before Smart Resend: removes the campaign's failed rows and lowers its fail count (not below 0). One transaction. */
const clearFailedMessagesAndDecrementCount = (campaignId, decrementAmount) => withTransaction(async (ctx) => {
    await changes(`DELETE FROM messages WHERE campaign_id = $1 AND (status LIKE 'error%' OR status = 'failed')`, [campaignId], ctx);
    await changes('UPDATE campaigns SET fail_count = GREATEST(0, fail_count - $1) WHERE id = $2', [decrementAmount, campaignId], ctx);
    return { success: true };
});

/**
 * Campaign extras stored after the campaign row exists (policy override, follow-up sequence, parent
 * campaign of a follow-up run). A separate UPDATE so campaign creation never depends on these columns.
 */
const setCampaignExtras = async (id, { policy, followupSequenceId, parentCampaignId, followupStep, abGroupId, variantLabel } = {}) => {
    const sets = []; const params = [];
    const add = (col, v) => { params.push(v); sets.push(`${col} = $${params.length}`); };
    if (policy !== undefined) add('policy', policy ? JSON.stringify(policy) : null);
    if (followupSequenceId !== undefined) add('followup_sequence_id', followupSequenceId || null);
    if (parentCampaignId !== undefined) add('parent_campaign_id', parentCampaignId || null);
    if (followupStep !== undefined) add('followup_step', followupStep || null);
    if (abGroupId !== undefined) add('ab_group_id', abGroupId || null);
    if (variantLabel !== undefined) add('variant_label', variantLabel || null);
    if (!sets.length) return 0;
    params.push(id);
    return changes(`UPDATE campaigns SET ${sets.join(', ')} WHERE id = $${params.length}`, params);
};

// ── Active executions (crash recovery) ──────────────────────────────────────

const saveActiveExecution = async (data) => {
    const { id, type, current_index, total_count, status, target_data, payload, respect_execution_windows = 1 } = data;
    await changes(
        `INSERT INTO active_executions (
             id, type, current_index, total_count, status, target_data, payload, respect_execution_windows, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO UPDATE SET type = EXCLUDED.type, current_index = EXCLUDED.current_index,
             total_count = EXCLUDED.total_count, status = EXCLUDED.status, target_data = EXCLUDED.target_data,
             payload = EXCLUDED.payload, respect_execution_windows = EXCLUDED.respect_execution_windows,
             updated_at = CURRENT_TIMESTAMP`,
        [id, type, current_index, total_count, status, JSON.stringify(target_data), JSON.stringify(payload), respect_execution_windows],
    );
    return { success: true };
};

const getActiveExecutions = async () => (await many('SELECT * FROM active_executions')).map((r) => ({
    ...r,
    target_data: parseJson(r.target_data),
    payload: parseJson(r.payload),
}));

/**
 * Saves progress. A null index (e.g. from the pause route) keeps the saved progress instead of erasing it
 * (Phase A-7: that made recovery restart from the first recipient). A real index also clears the in-flight
 * marker for the recipient just handled.
 */
const updateActiveExecutionProgress = async (id, currentIndex, status = 'running', totalCount = null) => {
    const params = [currentIndex, status];
    let sql = `UPDATE active_executions SET current_index = COALESCE(CAST($1 AS INTEGER), current_index),
                   in_flight_index = CASE WHEN CAST($1 AS INTEGER) IS NULL THEN in_flight_index ELSE NULL END,
                   status = $2, updated_at = CURRENT_TIMESTAMP`;
    if (totalCount !== null) {
        params.push(totalCount);
        sql += `, total_count = $${params.length}`;
    }
    params.push(id);
    sql += ` WHERE id = $${params.length}`;
    return { success: (await changes(sql, params)) > 0 };
};

/**
 * Why a running job is paused (F7, 2026-12-09), kept in its payload so the progress dialog can show it, also
 * after a reload. A null reason removes it (resume, or a pause by the user). The rest of the payload is kept.
 */
const setActiveExecutionPauseReason = async (id, reason) => ({
    success: (await changes(
        `UPDATE active_executions
            SET payload = CASE WHEN $2::text IS NULL THEN coalesce(payload, '{}'::jsonb) - 'pause_reason'
                               ELSE jsonb_set(coalesce(payload, '{}'::jsonb), '{pause_reason}', to_jsonb($2::text)) END,
                updated_at = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [String(id), reason ? String(reason).slice(0, 300) : null],
    )) > 0,
});

/** Marks the recipient about to be sent (crash safety: recovery skips it instead of re-sending). */
const markActiveExecutionInFlight = async (id, index) => ({
    success: (await changes('UPDATE active_executions SET in_flight_index = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2', [index, id])) > 0,
});

const removeActiveExecution = async (id) => ({
    success: (await changes('DELETE FROM active_executions WHERE id = $1', [id])) > 0,
});

module.exports = {
    createScheduledCampaign,
    getAllCampaigns,
    getScheduledCampaignById,
    getScheduledCampaigns,
    getDueCampaigns,
    updateScheduledCampaignStatus,
    incrementCampaignFailCount,
    toggleScheduledCampaignPause,
    setRunningCampaignPaused,
    cancelScheduledCampaign,
    deleteScheduledCampaign,
    resumeScheduledCampaign,
    getCampaignMessages,
    bulkInsertCancelledMessages,
    clearFailedMessagesAndDecrementCount,
    setCampaignExtras,
    saveActiveExecution,
    getActiveExecutions,
    updateActiveExecutionProgress,
    setActiveExecutionPauseReason,
    markActiveExecutionInFlight,
    removeActiveExecution,
};
