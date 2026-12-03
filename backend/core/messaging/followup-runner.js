'use strict';
/**
 * Follow-up runner (2026-12-03): every Settings › Campaign Rules › follow-up interval it looks at finished
 * campaigns that have a follow-up sequence, stops the sequence for people who replied / ordered / said STOP,
 * and sends the next due step as a campaign of its own ("<campaign> · Follow-up 2"), through the normal
 * campaign engine: same delays, daily limit, execution windows, blocklist, safety pause, report.
 *
 * One follow-up run at a time, and never while another campaign is sending (two campaigns at once would
 * double the sending speed). Recipients are claimed before the run starts, so nobody gets a step twice,
 * even after a restart.
 */
const followups = require('../repositories/followups');
const campaignPolicy = require('./campaign-policy');

const { isWhatsAppReady } = require('./send-guard');

const TICK_MS = 60 * 1000;
let timer = null;
let lastRun = 0;
let busy = false;

const parse = (v, dflt) => {
    if (v && typeof v === 'object') return v;
    try { return JSON.parse(v); } catch (e) { return dflt; }
};

/**
 * One pass. deps: { db, campaignService, templates? }. Returns what it did, e.g.
 * { started: { campaignId, step, recipients } } or { skipped: 'busy' | 'campaign_running' | … }.
 */
const runOnce = async ({ db, campaignService, force = false }) => {
    if (busy) return { skipped: 'busy' };
    busy = true;
    try {
        const policy = await campaignPolicy.getPolicy();
        if (!force && Date.now() - lastRun < policy.followup.check_interval_minutes * 60 * 1000) return { skipped: 'interval' };
        lastRun = Date.now();
        if (!isWhatsAppReady()) return { skipped: 'whatsapp_not_ready' };

        const actives = await db.getActiveExecutions().catch(() => []);
        if (actives.some((a) => a.status === 'running' || a.status === 'paused')) return { skipped: 'campaign_running' };

        const campaigns = await followups.campaignsWithFollowups();
        for (const c of campaigns) {
            const steps = parse(c.seq_steps, []);
            const stopOn = parse(c.seq_stop_on, { reply: true, order: true, tags: [] });
            await followups.applyStops(c.id, stopOn);
            for (let k = 1; k <= steps.length; k++) {
                const step = steps[k - 1];
                const due = await followups.claimDue({ campaignId: c.id, step: k, condition: step.condition, waitHours: step.wait_hours });
                if (due.length === 0) continue;

                let text = step.message;
                if (!text && step.template_id && typeof db.getTemplateById === 'function') {
                    const t = await db.getTemplateById(step.template_id).catch(() => null);
                    text = t ? t.content : '';
                }
                if (!text) continue; // template deleted: nothing to send (claimed rows stay at this step)
                const attachments = step.attachments && step.attachments.length ? step.attachments : [];

                const processId = `followup_${c.id}_${k}_${Date.now()}`;
                console.log(`[Followups] Campaign #${c.id} "${c.name}": step ${k} to ${due.length} recipient(s)`);
                campaignService.runInstantCampaign(processId, {
                    name: `${c.name} · Follow-up ${k}`.slice(0, 150),
                    targets: due.map((d) => ({ name: d.name || '', phone: d.phone })),
                    text,
                    attachments,
                    templateId: step.template_id || null,
                    delayMin: c.delaymin || undefined,
                    delayMax: c.delaymax || undefined,
                    executionWindows: parse(c.execution_windows, []),
                    respectExecutionWindows: c.respect_execution_windows !== 0 && c.respect_execution_windows !== false,
                    parentCampaignId: c.id,
                    followupStep: k,
                    // part of the same campaign: the frequency cap does not apply to its own follow-ups
                    policy: { frequency: { enabled: false } },
                });
                return { started: { campaignId: c.id, step: k, recipients: due.length, processId } };
            }
        }
        return { skipped: 'nothing_due' };
    } catch (e) {
        console.error('[Followups] run failed:', e.message);
        return { error: e.message };
    } finally {
        busy = false;
    }
};

const start = (deps) => {
    if (timer) return;
    timer = setInterval(() => { runOnce(deps); }, TICK_MS);
    if (timer.unref) timer.unref();
};
const stop = () => { if (timer) clearInterval(timer); timer = null; lastRun = 0; };

module.exports = { runOnce, start, stop };
