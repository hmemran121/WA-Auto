/**
 * Process control (cancel / pause / resume), instant campaign run, system status, campaign tracker and resend.
 * Moved out of server.js unchanged (Phase B-5.4: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { state: hub } = require('../socket/hub-state');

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
     * Body: { targets: Contact[], text: string, attachments: [], templateId: number }
     */
    const idempotencyCache = new Map();

    app.post('/api/campaigns/run-instant', (req, res) => {
        const { targets, text, attachments, templateId, delayMin, delayMax, executionWindows, respectExecutionWindows } = req.body;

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

            // Ensure accurate breakdown
            const sent = messages.filter(m => ['sent', 'delivered', 'read'].includes(m.status));
            const failed = messages.filter(m => m.status.startsWith('error'));
            // Include pending or unknown as well if necessary

            res.json({ success: true, messages, summary: { total: messages.length, sent: sent.length, failed: failed.length } });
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

            // Fetch the campaign to get template, message, delays etc
            const campaigns = await db.getAllCampaigns();
            const campaign = campaigns.find(c => String(c.id) === String(campaignId));

            if (!campaign) {
                return res.status(404).json({ success: false, error: 'Campaign not found' });
            }

            // Fetch failed messages
            const messages = await db.getCampaignMessages(campaignId);
            const failedNumbers = messages.filter(m => m.status.startsWith('error')).map(m => m.number);

            if (failedNumbers.length === 0) {
                return res.json({ success: false, message: 'No failed messages found to resend.' });
            }

            // Clean up historic failures to prevent duplicate entries before processing
            await db.clearFailedMessagesAndDecrementCount(campaignId, failedNumbers.length);

            // Reconstruct targets for the engine
            const targets = failedNumbers.map(num => ({ name: 'Unknown', number: num, phone: num }));

            // Re-use logic from run-instant-campaign
            const processId = `resend_campaign_${Date.now()}`;

            // Determine attachments based on template usage
            let attachments = [];
            let text = campaign.message;

            // Call the service to run only for failed numbers
            campaignService.runInstantCampaign(processId, {
                targets,
                text,
                attachments,
                templateId: campaign.template_id,
                delayMin: campaign.delayMin,
                delayMax: campaign.delayMax,
                executionWindows: campaign.execution_windows ? parseJson(campaign.execution_windows) : [],
                respectExecutionWindows: Boolean(campaign.respect_execution_windows),
                resyncCampaignId: campaign.id // Pass back the original campaign ID to append updates to the same campaign
            });

            res.json({ success: true, processId, resentCount: targets.length });
        } catch (err) {
            console.error('Smart Resend Error:', err);
            res.status(500).json({ success: false, error: err.message });
        }
    });
};
