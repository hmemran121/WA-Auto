/**
 * Process control (cancel / pause / resume), instant campaign run, system status, campaign tracker and resend.
 * Moved out of server.js unchanged (Phase B-5.4: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { state: hub } = require('../socket/hub-state');

const crypto = require('crypto');
const phoneFormatter = require('../utils/phoneFormatter');
const { campaignAttachments } = require('../core/messaging/campaign-media');
const recipients = require('../core/repositories/campaign-recipients');
const { sanitizeOverride } = require('../core/messaging/campaign-policy');
const { many } = require('../core/repositories/base');
const { isWhatsAppReady } = require('../core/messaging/send-guard');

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
            await db.setRunningCampaignPaused(id, true).catch(() => { }); // F6: a running one stays running, paused_at set
            await db.setActiveExecutionPauseReason(id, null).catch(() => { }); // F7: paused by the user, no reason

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

            // 3. DB Update for Scheduled Campaigns (Pending/Countdown). F1 (2026-12-09): a paused waiting campaign's
            // start moves by the pause length (+ extra minutes), as the resume dialog says and as the scheduled
            // route does; this route used to only flip it back to pending, so "None" in the dialog lost the pause.
            const waiting = await db.getScheduledCampaignById(id).catch(() => null);
            if (waiting && waiting.status === 'paused') {
                const extra = Math.max(0, parseInt(req.body && req.body.additional_minutes, 10) || 0);
                await db.resumeScheduledCampaign(id, extra).catch(() => { });
            } else {
                await db.toggleScheduledCampaignPause(id, false).catch(() => { });
            }
            await db.setRunningCampaignPaused(id, false).catch(() => { }); // F6: clears paused_at, status stays running
            await db.setActiveExecutionPauseReason(id, null).catch(() => { }); // F7: the reason no longer applies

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

    /**
     * A/B split: run two variants of a message at the same audience, 50/50 by a stable hash of the
     * phone so the same number always lands in the same variant. Each variant is its own campaign
     * (its own campaign_recipients funnel) sharing one ab_group_id, compared via GET /:id/ab.
     * Body: { name, targets, variants:[textA,textB], delayMin, delayMax, executionWindows,
     *         respectExecutionWindows, policy, followupSequenceId }
     */
    app.post('/api/campaigns/ab', async (req, res) => {
        try {
            const { name, targets, variants, delayMin, delayMax, executionWindows, respectExecutionWindows, policy, followupSequenceId } = req.body || {};
            if (!Array.isArray(targets) || targets.length === 0) return res.status(400).json({ success: false, error: 'targets array is required' });
            if (!Array.isArray(variants) || variants.length !== 2 || !String(variants[0]).trim() || !String(variants[1]).trim()) {
                return res.status(400).json({ success: false, error: 'exactly two non-empty variant messages are required' });
            }
            const hash = (p) => { let h = 0; for (let i = 0; i < p.length; i++) h = (h * 31 + p.charCodeAt(i)) >>> 0; return h; };
            const [targetsA, targetsB] = [[], []];
            for (const t of targets) {
                (hash(String(t.phone || t.number)) % 2 === 0 ? targetsA : targetsB).push(t);
            }

            const base = {
                type: 'instant', target_type: 'contact', target_id: 'bulk', scheduled_at: null,
                delayMin, delayMax, execution_windows: executionWindows, respect_execution_windows: respectExecutionWindows ? 1 : 0,
            };
            const rowA = await db.createScheduledCampaign({ ...base, name: `${String(name || '').trim() || 'A/B'} · A`, message: variants[0], target_name: 'A/B · A', total_recipients: targetsA.length });
            const rowB = await db.createScheduledCampaign({ ...base, name: `${String(name || '').trim() || 'A/B'} · B`, message: variants[1], target_name: 'A/B · B', total_recipients: targetsB.length });

            const abGroupId = crypto.randomUUID();
            const extras = { abGroupId, policy: sanitizeOverride(policy), followupSequenceId: parseInt(followupSequenceId, 10) || null };
            await db.setCampaignExtras(rowA.id, { ...extras, variantLabel: 'A' });
            await db.setCampaignExtras(rowB.id, { ...extras, variantLabel: 'B' });

            const ts = Date.now();
            campaignService.runInstantCampaign(`ab_${ts}_A`, {
                name: rowA.name, targets: targetsA, text: variants[0], delayMin, delayMax, executionWindows, respectExecutionWindows,
                policy: sanitizeOverride(policy), followupSequenceId: parseInt(followupSequenceId, 10) || null,
                resyncCampaignId: rowA.id, abGroupId, variantLabel: 'A',
            });
            campaignService.runInstantCampaign(`ab_${ts}_B`, {
                name: rowB.name, targets: targetsB, text: variants[1], delayMin, delayMax, executionWindows, respectExecutionWindows,
                policy: sanitizeOverride(policy), followupSequenceId: parseInt(followupSequenceId, 10) || null,
                resyncCampaignId: rowB.id, abGroupId, variantLabel: 'B',
            });

            io.emit('scheduled_campaigns_changed');
            res.json({ success: true, abGroupId, aCount: targetsA.length, bCount: targetsB.length, campaignA: rowA.id, campaignB: rowB.id,
                processIds: [`ab_${ts}_A`, `ab_${ts}_B`] });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * A/B compare: the other variant(s) of this campaign, side by side on their funnels.
     */
    app.get('/api/campaigns/:id/ab', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return res.status(400).json({ success: false, error: 'Invalid campaign id' });
            const campaign = await db.getScheduledCampaignById(id);
            if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
            if (!campaign.ab_group_id) return res.json({ success: true, abGroupId: null, variants: [] });

            const siblings = await many(
                `SELECT id, name, variant_label, total_recipients FROM campaigns WHERE ab_group_id = $1 ORDER BY variant_label`,
                [campaign.ab_group_id],
            );
            const variants = [];
            for (const sib of siblings) {
                const s = await recipients.summary(sib.id);
                variants.push({
                    label: sib.variant_label || '?', campaignId: sib.id, name: sib.name,
                    sent: s.sent, read: s.read, replied: s.replied, total: Number(sib.total_recipients) || 0,
                });
            }
            // winner: most replies, tie on most reads
            variants.sort((a, b) => (b.replied - a.replied) || (b.read - a.read));
            const winner = variants.length > 1 && variants[0].replied > 0 ? variants[0].label : null;
            res.json({ success: true, abGroupId: campaign.ab_group_id, winner, variants });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * Test send: deliver one message to a single number right now (no campaign row, no recipient
     * tracking) so the user can preview before launching a real campaign. Refused when WhatsApp is
     * not ready. Body: { phone, text, attachments? }
     */
    app.post('/api/campaigns/test-send', async (req, res) => {
        try {
            const { phone, text, attachments } = req.body || {};
            const clean = phoneFormatter.formatNumber(String(phone || ''));
            if (!clean || !/^\d{8,15}$/.test(clean)) return res.status(400).json({ success: false, error: 'a valid phone number is required' });
            if (!String(text || '').trim() && !(Array.isArray(attachments) && attachments.length)) {
                return res.status(400).json({ success: false, error: 'there is nothing to send' });
            }
            if (!isWhatsAppReady()) return res.status(503).json({ success: false, error: 'WhatsApp is not connected. Connect it, then try the test send.' });

            const result = await campaignService.sendWithAck({
                chatId: `${clean}@c.us`, to: clean, text: String(text || ''), contactName: 'Test',
                attachments: Array.isArray(attachments) ? attachments : [], campaignId: null,
            }, 30000);

            res.json({
                success: !!result.success,
                unconfirmed: !!result.unconfirmed,
                notOnWhatsApp: !!result.notOnWhatsApp,
                error: result.success ? null : (result.reason || 'Send failed'),
            });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * Best time to send: the hours of day when recipients actually open campaign messages (last 60
     * days), in the Settings timezone. No data yet → a sensible default. ?days= is capped at 60.
     */
    app.get('/api/campaigns/best-send-time', async (req, res) => {
        try {
            const days = Math.max(1, Math.min(parseInt(req.query.days, 10) || 60, 60));
            const settings = await db.getAllSettings().catch(() => ({}));
            const offset = parseInt(settings.timezone_offset, 10) || 0;
            const rows = await many(
                `SELECT EXTRACT(HOUR FROM coalesce(r.read_at, r.delivered_at) AT TIME ZONE ($2 || ' minutes')::interval)::int AS hour,
                        count(*)::int AS count
                   FROM campaign_recipients r
                  WHERE coalesce(r.read_at, r.delivered_at) IS NOT NULL
                    AND coalesce(r.read_at, r.delivered_at) > now() - ($1 || ' days')::interval
                  GROUP BY 1 ORDER BY count DESC, hour ASC`,
                [String(days), String(offset)],
            );
            const top = rows.slice(0, 3).map((r) => ({ hour: r.hour, count: Number(r.count) }));
            res.json({ success: true, bestHour: top.length ? top[0].hour : 11, top, sampleSize: rows.reduce((s, r) => s + r.count, 0), days });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * The campaign's hottest leads (top 25): recent order > active reply > highest engagement.
     */
    app.get('/api/campaigns/:id/hot-leads', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return res.status(400).json({ success: false, error: 'Invalid campaign id' });
            const campaign = await db.getScheduledCampaignById(id);
            if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
            const leads = await recipients.hotLeads(id);
            res.json({ success: true, leads });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * Revenue attributed to a campaign: orders placed by its recipients in the days after they were
     * messaged. ?window_days= (1–30, default 7).
     */
    app.get('/api/campaigns/:id/revenue', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return res.status(400).json({ success: false, error: 'Invalid campaign id' });
            const campaign = await db.getScheduledCampaignById(id);
            if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
            const data = await recipients.revenue(id, req.query.window_days);
            res.json({ success: true, ...data });
        } catch (err) {
            res.status(500).json({ success: false, error: err.message });
        }
    });

    /**
     * Campaign report as a CSV download. ?filter= is the same key the JSON report uses; the response
     * streams as an attachment so the browser can save it straight away.
     */
    app.get('/api/campaigns/:id/recipients.csv', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return res.status(400).json({ success: false, error: 'Invalid campaign id' });
            const campaign = await db.getScheduledCampaignById(id);
            if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
            const filter = req.query.filter && recipients.FILTERS[req.query.filter] ? req.query.filter : null;
            const body = await recipients.csv(id, filter);
            const safeName = String(campaign.name || `campaign_${id}`).replace(/[^\w-]+/g, '_').slice(0, 60);
            res.set('Content-Type', 'text/csv; charset=utf-8');
            res.set('Content-Disposition', `attachment; filename="${safeName}_recipients.csv"`);
            res.send(body);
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
