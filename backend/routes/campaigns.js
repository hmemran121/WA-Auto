/**
 * Scheduled campaigns.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { sanitizeOverride } = require('../core/messaging/campaign-policy');
const recurrence = require('../core/messaging/recurrence');
const schedule = require('../core/repositories/campaign-schedule');

/** A refused edit of a waiting campaign: bad input 400, a campaign that is gone or already running 409
 *  (schedule test step 4, 2026-12-10: every refusal used to answer 409). */
const statusForScheduleEdit = (result) => (result && result.reason === 'invalid' ? 400 : 409);

module.exports = function register(app, ctx) {
    const { CampaignService, db, getActiveExecutionState, io, pausedProcesses,
        setCampaignPaused, } = ctx;

    // ─── Scheduled Campaigns APIs ───────────────────────────────────────────────────────────────

    /**
     * POST /api/campaigns/schedule
     * Create a new scheduled campaign.
     * Body: { name, message, target_type, target_id, target_name, scheduled_at, total_recipients }
     */
    app.post('/api/campaigns/schedule', async (req, res) => {
        const { name, message, target_type, target_id, target_name, scheduled_at, total_recipients, template_id } = req.body;

        if (!name || !message || !target_type || !target_id || !scheduled_at) {
            return res.status(400).json({
                error: 'name, message, target_type, target_id, and scheduled_at are required'
            });
        }
        if (!['contact', 'group'].includes(target_type)) {
            return res.status(400).json({ error: 'target_type must be "contact" or "group"' });
        }

        // Ensure scheduled_at is in the future
        const scheduledDate = new Date(scheduled_at);
        if (isNaN(scheduledDate.getTime()) || scheduledDate <= new Date()) {
            return res.status(400).json({ error: 'scheduled_at must be a valid future datetime' });
        }

        try {
            const result = await db.createScheduledCampaign({
                name,
                message,
                target_type,
                target_id,
                target_name: target_name || null,
                scheduled_at: scheduledDate.toISOString(),
                total_recipients: total_recipients || 0,
                template_id: template_id || null,
                delayMin: req.body.delayMin,
                delayMax: req.body.delayMax,
                // the campaign's own sending hours (both spellings: the AI form used to send execution_windows)
                execution_windows: (() => {
                    let w = req.body.executionWindows !== undefined ? req.body.executionWindows : req.body.execution_windows;
                    if (typeof w === 'string') { try { w = JSON.parse(w); } catch (e) { w = null; } }
                    return Array.isArray(w) ? w.filter((x) => x && x.start && x.end).slice(0, 10) : null;
                })(),
                respect_execution_windows: (() => {
                    const v = req.body.respectExecutionWindows !== undefined ? req.body.respectExecutionWindows : req.body.respect_execution_windows;
                    return v !== undefined ? (v ? 1 : 0) : 1;
                })(),
                // media edited on the campaign screen (used to be dropped; the template's media was sent)
                attachments: Array.isArray(req.body.attachments) ? req.body.attachments.filter((a) => a && typeof a.url === 'string').slice(0, 10) : null
            });
            // This campaign's own rules and follow-up sequence (stored separately: see db.setCampaignExtras)
            const policy = sanitizeOverride(req.body.policy);
            const followupSequenceId = parseInt(req.body.followupSequenceId, 10) || null;
            if (policy || followupSequenceId) {
                await db.setCampaignExtras(result.id, { policy: policy || undefined, followupSequenceId: followupSequenceId || undefined });
            }
            // Repeat rule (recurring campaign): each occurrence is created when the previous one starts
            const rule = recurrence.normalizeRule(req.body.recurrence ? { ...req.body.recurrence, anchor: scheduledDate.toISOString() } : null);
            if (rule) {
                await schedule.setRecurrence(result.id, rule).catch((e) => {
                    if (!schedule.isMissingRecurrence(e)) throw e;
                    result.recurrenceWarning = 'Saved without repeating: recurring campaigns need the database update first.';
                });
            }
            io.emit('scheduled_campaigns_changed');
            res.json({ success: true, id: result.id, ...(rule && !result.recurrenceWarning ? { repeats: recurrence.describe(rule) } : {}), ...(result.recurrenceWarning ? { warning: result.recurrenceWarning } : {}) });
        } catch (err) {
            console.error('[Hub] Schedule campaign error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * GET /api/campaigns/scheduled
     * Returns all pending/running scheduled campaigns.
     */
    app.get('/api/campaigns/scheduled', async (req, res) => {
        try {
            const showAll = req.query.all === 'true';
            const campaigns = await db.getScheduledCampaigns(showAll);
            res.json({ success: true, campaigns });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * GET /api/campaigns/scheduled/:id/details
     * Returns individual message logs for a specific campaign.
     */
    app.get('/api/campaigns/scheduled/:id/details', async (req, res) => {
        try {
            const messages = await db.getCampaignMessages(req.params.id);
            res.json({ success: true, messages });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/campaigns/active-execution', (req, res) => {
        const state = getActiveExecutionState();
        res.json({ success: true, execution: state });
    });

    /**
     * PATCH /api/campaigns/scheduled/:id/cancel
     * Cancel a pending scheduled campaign.
     */
    app.patch('/api/campaigns/scheduled/:id/cancel', async (req, res) => {
        try {
            const result = await db.cancelScheduledCampaign(req.params.id);
            if (result.success) {
                io.emit('scheduled_campaigns_changed');
                res.json({ success: true });
            } else {
                res.status(409).json({ error: 'Campaign cannot be cancelled (not in pending state)' });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * PATCH /api/campaigns/scheduled/:id/pause
     */
    app.patch('/api/campaigns/scheduled/:id/pause', async (req, res) => {
        try {
            const id = String(req.params.id);
            const result = await db.toggleScheduledCampaignPause(id, true);
            if (result.success) {
                pausedProcesses.set(id, true); // Notify CampaignService engine
                setCampaignPaused(id, true);  // Notify Scheduler engine
                io.emit('scheduled_campaigns_changed');
                io.emit('execution_state_changed', { campaignId: id, state: 'paused' });
                res.json({ success: true });
            } else {
                res.status(409).json({ error: 'Campaign cannot be paused' });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * PATCH /api/campaigns/scheduled/:id
     * Update a pending scheduled campaign (e.g. message or next scheduled time).
     */
    app.patch('/api/campaigns/scheduled/:id', async (req, res) => {
        try {
            const { message, scheduled_at } = req.body;
            // db.updateScheduledCampaign never existed: this route always answered 500 (popup Save / +5m)
            const result = await schedule.updatePending(req.params.id, { message, scheduled_at });

            if (result.success) {
                io.emit('scheduled_campaigns_changed');
                res.json({ success: true });
            } else {
                res.status(statusForScheduleEdit(result)).json({ success: false, error: result.error || 'Update failed' });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * PATCH /api/campaigns/scheduled/:id/clear-overlap
     * Countdown overlap button (F3): moves a waiting campaign to the first start time at least 5 min away
     * from every other waiting campaign. Returns { success, moved, scheduled_at }.
     */
    app.patch('/api/campaigns/scheduled/:id/clear-overlap', async (req, res) => {
        try {
            const result = await schedule.clearOverlap(req.params.id);
            if (!result.success) return res.status(statusForScheduleEdit(result)).json(result);
            if (result.moved) io.emit('scheduled_campaigns_changed');
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.patch('/api/campaigns/scheduled/:id/resume', async (req, res) => {
        try {
            const id = String(req.params.id);
            const additionalMinutes = parseInt(req.body.additional_minutes) || 0;

            // Prevents redundant resumes if already in the middle of a resume/running
            const currentCampaign = await db.getScheduledCampaignById(id);
            if (currentCampaign && currentCampaign.status !== 'paused') {
                return res.json({ success: true, message: 'Campaign is not paused' });
            }

            const result = await db.resumeScheduledCampaign(id, additionalMinutes);
            if (result.success) {
                pausedProcesses.delete(id); // Notify CampaignService engine
                setCampaignPaused(id, false); // Notify Scheduler engine
                io.emit('scheduled_campaigns_changed');
                io.emit('execution_state_changed', { campaignId: id, state: 'running' });
                res.json({ success: true, newScheduledAt: result.newScheduledAt });
            } else {
                res.status(409).json({ error: result.error || 'Campaign cannot be resumed' });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * DELETE /api/campaigns/scheduled/:id
     * Hard delete a cancelled/completed/failed campaign from the queue.
     */
    app.delete('/api/campaigns/scheduled/:id', async (req, res) => {
        try {
            const result = await db.deleteScheduledCampaign(req.params.id);
            if (result.success) {
                io.emit('scheduled_campaigns_changed');
                res.json({ success: true });
            } else if (result.reason === 'not_found') {
                res.status(404).json({ success: false, error: 'Campaign not found (already deleted?)' });
            } else {
                res.status(409).json({ success: false, error: 'Campaign cannot be deleted (must be cancelled/completed/failed first)' });
            }
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * GET /api/settings/scheduler
     * Returns current scheduler delay settings.
     */
    app.get('/api/settings/scheduler', async (req, res) => {
        try {
            const settings = await db.getAllSettings();
            res.json({
                success: true,
                delayMinMs: parseInt(settings.scheduler_delay_min_ms || '8000', 10),
                delayMaxMs: parseInt(settings.scheduler_delay_max_ms || '15000', 10),
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * PATCH /api/settings/scheduler
     * Updates scheduler delay settings.
     */
    app.patch('/api/settings/scheduler', async (req, res) => {
        try {
            const { delayMinMs, delayMaxMs } = req.body;
            await db.setSetting('scheduler_delay_min_ms', delayMinMs);
            await db.setSetting('scheduler_delay_max_ms', delayMaxMs);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * GET /api/settings
     * Fetch all application settings
     */
};
