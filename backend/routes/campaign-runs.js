/**
 * Process control (cancel / pause / resume), instant campaign run, system status, campaign tracker and resend.
 * Moved out of server.js unchanged (Phase B-5.4: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { state: hub } = require('../socket/hub-state');

const { campaignAttachments } = require('../core/messaging/campaign-media');
const recipients = require('../core/repositories/campaign-recipients');
const { sanitizeOverride } = require('../core/messaging/campaign-policy');

module.exports = function register(app, ctx) {
    const { campaignService, cancelledProcesses, db, io, parseJson, pausedProcesses, setCampaignCancelled,
        setCampaignPaused } = ctx;

    // Process Control Endpoints
    app.patch('/api/processes/:id/cancel', async (req, res) => {
        const id = String(req.params.id);
        cancelledProcesses.set(id, true);
        campaignService.cancelProcess(id); // Notify campaign service
        setCampaignCancelled(id, db).catch(() => { }); // Also notify scheduler if it's a scheduled execution

        // Sync DB status for scheduled campaigns
        await db.cancelScheduledCampaign(id).catch(() => { });

        try {
            await db.removeActiveExecution(id);
        } catch (err) { }

        io.emit('scheduled_campaigns_changed');
        res.json({ success: true, message: `Process ${id} marked for cancellation` });
    });

    app.patch('/api/processes/:id/pause', async (req, res) => {
        try {
            const id = String(req.params.id);
            if (pausedProcesses.has(id)) {
                return res.json({ success: true, message: 'Already paused' });
            }
            pausedProcesses.set(id, true);
            setCampaignPaused(id, true); // Notify scheduler engine
            await db.updateActiveExecutionProgress(id, null, 'paused').catch(() => { });
            await db.toggleScheduledCampaignPause(id, true).catch(() => { }); // Persist to DB if scheduled

            io.emit('scheduled_campaigns_changed');
            io.emit('execution_state_changed', { campaignId: id, state: 'paused' });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.patch('/api/processes/:id/resume', async (req, res) => {
        try {
            const id = String(req.params.id);

            // 1. In-memory update
            pausedProcesses.delete(id);
            setCampaignPaused(id, false); // Notify scheduler engine

            // 2. DB Update for Active Executions (Instant/Running)
            const allExecutions = await db.getActiveExecutions().catch(() => []);
            const exe = allExecutions.find(e => e.id === id);
            if (exe) {
                await db.updateActiveExecutionProgress(id, exe.current_index, 'running').catch(() => null);
            }

            // 3. DB Update for Scheduled Campaigns (Pending/Countdown)
            await db.toggleScheduledCampaignPause(id, false).catch(() => { });

            io.emit('scheduled_campaigns_changed');
            io.emit('execution_state_changed', { campaignId: id, state: 'running' });
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    /**
     * POST /api/campaigns/run-instant
     * Starts a server-side mass campaign.
     * Body: { name?: string, targets: Contact[], text: string, attachments: [], templateId: number }
     */
    const idempotencyCache = new Map();

    app.post('/api/campaigns/run-instant', (req, res) => {
        const { name, targets, text, attachments, templateId, delayMin, delayMax, executionWindows, respectExecutionWindows, policy, followupSequenceId } = req.body;

        // Quick Hash for Request Lock (Prevents double-clicks)
        const reqHash = `launch_${req.ip}_${targets?.length}_${text?.substring(0, 20)}`;
        if (idempotencyCache.has(reqHash)) {
            return res.status(429).json({ error: 'Duplicate request detected. Please wait.', success: false });
        }
        idempotencyCache.set(reqHash, true);
        setTimeout(() => idempotencyCache.delete(reqHash), 3000);

        if (!targets || !Array.isArray(targets) || targets.length === 0) {
            return res.status(400).json({ error: 'targets array is required' });
        }
        const processId = `instant_campaign_${Date.now()}`;

        // Start background process
        campaignService.runInstantCampaign(processId, {
            name, // shown in the tracker and report; the service trims it and falls back to a dated name
            policy: sanitizeOverride(policy), // this campaign's own rules (frequency cap, safety)
            followupSequenceId: parseInt(followupSequenceId, 10) || null,
            targets,
            text,
            attachments,
            templateId,
            delayMin,
            delayMax,
            executionWindows,
            respectExecutionWindows
        });

        res.json({ success: true, processId });
    });

    app.get('/api/system/status', (req, res) => {
        res.json({
            success: true,
            whatsapp: hub.waStatus.state, // 'initial', 'ready', 'qr', etc.
            timestamp: new Date().toISOString()
        });
    });

    // ── Unified Campaign Tracker APIs ──────────────────────────────────────────

    app.get('/api/campaigns', async (req, res) => {
        try {
            const campaigns = await db.getAllCampaigns();
            res.json({ success: true, campaigns });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/campaigns/:id/details', async (req, res) => {
        try {
            const campaignId = req.params.id;
            const messages = await db.getCampaignMessages(campaignId);

            // Legacy breakdown from the messages table ('failed' is how failed sends are stored; 'error…' = cancelled)
            const sent = messages.filter(m => ['sent', 'delivered', 'read', 'played'].includes(m.status));
            const failed = messages.filter(m => m.status === 'failed' || String(m.status || '').startsWith('error'));

            res.json({ success: true, messages, summary: { total: messages.length, sent: sent.length, failed: failed.length } });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * Campaign report: funnel (sent → delivered → read → replied, failed, unconfirmed, skipped, opted out) and the
     * recipients with their times and first reply. ?filter= sent|delivered|read|replied|read_no_reply|no_reply|
     * failed|unconfirmed|skipped|opted_out, ?limit= (max 5000), ?offset=
     */
    app.get('/api/campaigns/:id/recipients', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return res.status(400).json({ success: false, error: 'Invalid campaign id' });
            const campaign = await db.getScheduledCampaignById(id);
            if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
            const { filter, limit, offset } = req.query || {};
            const [funnel, items] = await Promise.all([
                recipients.summary(id),
                recipients.list(id, { filter, limit, offset }),
            ]);
            res.json({
                success: true,
                campaign: { id: campaign.id, name: campaign.name, status: campaign.status, type: campaign.type, total_recipients: campaign.total_recipients, created_at: campaign.created_at },
                funnel: { total: Number(campaign.total_recipients) || 0, ...funnel },
                items,
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.post('/api/campaigns/:id/resend', async (req, res) => {
        try {
            const campaignId = req.params.id;

            // Quick Hash for Request Lock (Prevents double-clicks triggering dual db wipe)
            const reqHash = `resend_${req.ip}_${campaignId}`;
            if (idempotencyCache.has(reqHash)) {
                return res.status(429).json({ error: 'Duplicate resend request detected. Please wait.', success: false });
            }
            idempotencyCache.set(reqHash, true);
            setTimeout(() => idempotencyCache.delete(reqHash), 5000); // 5s lock for DB heavy lifting

            const campaign = await db.getScheduledCampaignById(campaignId);
            if (!campaign) {
                return res.status(404).json({ success: false, error: 'Campaign not found' });
            }

            // Failed sends ('failed'; legacy/cancelled rows 'error…'), minus numbers that got the message after
            // all (e.g. the scheduler's 5-minute retry). Unconfirmed sends are never resent (they may have arrived).
            const messages = await db.getCampaignMessages(campaignId);
            const isFailed = (st) => st === 'failed' || String(st || '').startsWith('error');
            const delivered = new Set(messages.filter((m) => ['sent', 'delivered', 'read', 'played'].includes(m.status)).map((m) => m.number));
            const byNumber = new Map();
            for (const m of messages) {
                if (isFailed(m.status) && !delivered.has(m.number) && !byNumber.has(m.number)) byNumber.set(m.number, m);
            }

            if (byNumber.size === 0) {
                return res.json({ success: false, message: 'No failed messages found to resend.' });
            }

            // Clean up historic failures to prevent duplicate entries before processing
            const failedRows = messages.filter((m) => isFailed(m.status)).length;
            await db.clearFailedMessagesAndDecrementCount(campaignId, failedRows);

            // Names come from the contact (for {{name}}); the engine skips blocklisted numbers itself
            const targets = [...byNumber.values()].map((m) => ({ name: m.contactName || '', number: m.number, phone: m.number }));

            const processId = `resend_campaign_${Date.now()}`;
            campaignService.runInstantCampaign(processId, {
                targets,
                text: campaign.message,
                attachments: campaignAttachments(campaign),
                templateId: campaign.template_id,
                delayMin: campaign.delaymin || undefined,
                delayMax: campaign.delaymax || undefined,
                executionWindows: campaign.execution_windows ? parseJson(campaign.execution_windows) : [],
                respectExecutionWindows: Boolean(campaign.respect_execution_windows),
                resyncCampaignId: campaign.id // updates go to the original campaign
            });

            res.json({ success: true, processId, resentCount: targets.length });
        } catch (err) {
            console.error('Smart Resend Error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });
};
