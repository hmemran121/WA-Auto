/**
 * scheduler.js — Scheduled Campaign Engine
 * Runs every minute via node-cron, checks for due campaigns and fires them
 * through the existing Socket.io → WhatsApp Service pipeline.
 */

'use strict';

const cron = require('node-cron');
const fs = require('fs');
const path = require('path');
const phoneFormatter = require('./utils/phoneFormatter');
const schedulerBus = require('./schedulerBus');
const { emitToService } = require('./core/auth/socket-policy');
const { ackTimeoutFor, registerTimedOut, isWhatsAppReady, createUnconfirmedTracker, recoveryStartIndex, BLOCK_LABEL, checkBlocklist, rememberNotOnWhatsApp, waitForDailyQuota, trackRecipient, campaignRules, audienceExclusions, safetyCheck, skipLabel } = require('./core/messaging/send-guard');
const lane = require('./core/messaging/send-lane');
const recurrence = require('./core/messaging/recurrence');
const scheduleRepo = require('./core/repositories/campaign-schedule');
const { createGate, createPacer, createLiveRules, retryCandidates, runRetryPass, sendingRules, parseWindows } = require('./core/messaging/send-flow');
const planner = require('./core/messaging/campaign-planner');

/** Anti-ban floor: no delay between two messages is ever shorter than this, whatever the UI sends. */
const MIN_DELAY_MS = 5000;
/** Live speed control range (1 = the campaign's own delays, 2 = twice as fast, never below MIN_DELAY_MS). */
const SPEED_MIN = 0.5;
const SPEED_MAX = 2;

const debugLog = (msg) => {
    if (process.env.DEBUG === 'true') console.log(msg);
};

const SANE_DEFAULTS = {
    DELAY_MIN: 15000,
    DELAY_MAX: 25000,
    BATCH_MIN: 30,
    BATCH_MAX: 50,
    BREAK_MIN: 120000,
    BREAK_MAX: 300000
};


// ── In-memory pause/cancel state for running campaigns ─────────────────────
const campaignState = new Map(); // campaignId → { paused: boolean, cancelled: boolean, delayMinMs: number, delayMaxMs: number, consecutiveFailCount: number }

function setCampaignPaused(id, isPaused) {
    const stringId = String(id);
    const current = campaignState.get(stringId) || { paused: false, cancelled: false, consecutiveFailCount: 0 };
    if (current.paused === isPaused) return; // Prevent redundant logging
    campaignState.set(stringId, { ...current, paused: isPaused });
    console.log(`[Scheduler] Campaign #${stringId} ${isPaused ? 'paused' : 'resumed'} in-memory.`);
}

async function setCampaignCancelled(id, db = null) {
    const stringId = String(id);
    const current = campaignState.get(stringId) || { paused: false, cancelled: false, consecutiveFailCount: 0 };
    campaignState.set(stringId, { ...current, cancelled: true });
    console.log(`[Scheduler] Campaign #${stringId} cancelled in-memory.`);

    // Persist to DB if possible (to make it permanent in Queue/History)
    if (db) {
        try {
            if (typeof db.cancelScheduledCampaign === 'function') {
                await db.cancelScheduledCampaign(id);
            }
            if (typeof db.removeActiveExecution === 'function') {
                await db.removeActiveExecution(id);
            }
        } catch (err) {
            console.error(`[Scheduler] Failed to persist cancellation for #${id}:`, err.message);
        }
    }
}

/** Delays always respect the anti-ban floor, and max is at least 1 s above min. */
function safeDelays(min, max) {
    const lo = Math.max(MIN_DELAY_MS, Math.round(min));
    return { delayMinMs: lo, delayMaxMs: Math.max(lo + 1000, Math.round(max)) };
}

/**
 * Sets a RUNNING campaign's delays (clamped to the anti-ban floor). Unknown campaigns and bad numbers are
 * refused. Returns { ok, delayMinMs, delayMaxMs } or { ok: false, error }.
 */
function updateCampaignDelay(id, delayMinMs, delayMaxMs) {
    const stringId = String(id);
    const current = campaignState.get(stringId);
    const min = Number(delayMinMs);
    const max = Number(delayMaxMs);
    if (!current || current.cancelled) return { ok: false, error: 'Campaign is not running' };
    if (!Number.isFinite(min) || !Number.isFinite(max) || min <= 0 || max <= 0) return { ok: false, error: 'Invalid delay' };
    const next = safeDelays(min, Math.max(min, max));
    console.log(`[Scheduler] Adjusting delays for #${stringId}: ${next.delayMinMs}-${next.delayMaxMs}ms`);
    campaignState.set(stringId, { ...current, ...next });
    return { ok: true, ...next };
}

/**
 * Live speed: a factor on the campaign's OWN delays (set when it started), 0.5–2, never below the floor.
 * Returns { ok, speed, delayMinMs, delayMaxMs } or { ok: false, error }.
 */
function setCampaignSpeed(id, speed) {
    const stringId = String(id);
    const current = campaignState.get(stringId);
    const factor = Number(speed);
    if (!current || current.cancelled) return { ok: false, error: 'Campaign is not running' };
    if (!Number.isFinite(factor)) return { ok: false, error: 'Invalid speed' };
    const clamped = Math.min(SPEED_MAX, Math.max(SPEED_MIN, factor));
    const baseMin = current.baseDelayMinMs || current.delayMinMs || SANE_DEFAULTS.DELAY_MIN;
    const baseMax = current.baseDelayMaxMs || current.delayMaxMs || SANE_DEFAULTS.DELAY_MAX;
    const next = safeDelays(baseMin / clamped, baseMax / clamped);
    campaignState.set(stringId, { ...current, ...next, speed: clamped, baseDelayMinMs: baseMin, baseDelayMaxMs: baseMax });
    console.log(`[Scheduler] Speed for #${stringId}: ${clamped}x → ${next.delayMinMs}-${next.delayMaxMs}ms`);
    return { ok: true, speed: clamped, ...next };
}

function isCampaignPaused(id) {
    return campaignState.get(String(id))?.paused === true;
}

/** Live text edit for a RUNNING scheduled campaign. Returns true when the next sends will use it. */
function updateScheduledContent(id, text) {
    const stringId = String(id);
    const current = campaignState.get(stringId);
    if (!current || current.cancelled || typeof text !== 'string' || !text.trim()) return false;
    campaignState.set(stringId, { ...current, textOverride: text });
    console.log(`[Scheduler] Live content update applied for campaign #${stringId}`);
    return true;
}

function isCampaignCancelled(id) {
    return campaignState.get(String(id))?.cancelled === true;
}

function clearCampaignState(id) {
    campaignState.delete(String(id));
}

/**
 * Interruptible delay that checks for cancellation every 500ms
 */
async function interruptibleHumanDelay(campaignId, minMs, maxMs, io, currentCount) {
    const totalDelay = minMs + Math.random() * (maxMs - minMs);
    const start = Date.now();
    let waitOffset = 0;
    let wasPaused = false;

    // Use a smaller heartbeat for tests
    const heartbeat = (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined) ? 10 : 500;

    let logSentForPause = false;
    let logSentForResume = false;

    while (Date.now() - (start + waitOffset) < totalDelay) {
        if (isCampaignCancelled(campaignId)) return;
        if (isCampaignPaused(campaignId)) {
            wasPaused = true;
            logSentForResume = false; // Reset resume flag
            await new Promise(r => setTimeout(r, heartbeat));
            waitOffset += heartbeat;

            // Sync UI countdown and show PAUSED state
            if (io) {
                const remaining = Math.max(0, totalDelay - (Date.now() - (start + waitOffset)));
                const payload = {
                    id: String(campaignId),
                    campaignId: campaignId,
                    statusDetail: 'paused',
                    current: currentCount,
                    antiBan: {
                        jitter: {
                            current: (remaining / 1000).toFixed(1),
                            expiresAt: Date.now() + remaining
                        }
                    }
                };

                // Only add message once per pause state
                if (!logSentForPause) {
                    payload.message = '⏸ Human Jitter Paused. Waiting for resume...';
                    payload.type = 'info';
                    logSentForPause = true;
                }

                io.emit('process_update', payload);
            }
            continue;
        } else if (wasPaused) {
            wasPaused = false;
            logSentForPause = false; // Reset pause flag
            // Resync UI countdown immediately on unpause
            if (io) {
                const remaining = Math.max(0, totalDelay - (Date.now() - (start + waitOffset)));
                const payload = {
                    id: String(campaignId),
                    campaignId: campaignId,
                    statusDetail: 'jitter_wait',
                    current: currentCount,
                    antiBan: {
                        jitter: {
                            current: (remaining / 1000).toFixed(1),
                            expiresAt: Date.now() + remaining
                        }
                    }
                };

                if (!logSentForResume) {
                    payload.message = '▶ Jitter Resumed. Continuing...';
                    payload.type = 'info';
                    logSentForResume = true;
                }

                io.emit('process_update', payload);
            }
        }

        // Dynamic wait to avoid 10ms 100% CPU lockouts while retaining precision.
        const timeRemaining = totalDelay - (Date.now() - (start + waitOffset));
        const waitTime = Math.min(heartbeat, Math.max(10, timeRemaining));
        if (waitTime > 0) {
            await new Promise(r => setTimeout(r, waitTime));
        }
    }
}

/**
 * Wait while a campaign is paused. Resolves when unpaused or cancelled.
 */
async function waitIfPaused(campaignId, io, name) {
    while (isCampaignPaused(campaignId)) {
        if (isCampaignCancelled(campaignId)) return;
        await new Promise(r => setTimeout(r, 1000)); // Relaxed from 500ms to 1s to save DB calls and CPU
    }
}

/**
 * Send a single message and wait for real acknowledgment from the whatsapp-service
 * via the shared schedulerBus EventEmitter.
 * Returns { success: true } or { success: false, reason: string }.
 */
/**
 * Pause a running scheduled campaign for safety (C-12) and tell the dashboard why. The in-memory pause happens
 * at once (callers do not await); the returned promise settles once the DB rows are saved. The campaign row
 * keeps status 'running' and gets paused_at (F6), so the Scheduled queue shows it as paused.
 */
async function pauseScheduledForSafety(io, db, id, reason) {
    setCampaignPaused(String(id), true);
    console.warn(`[Scheduler] Auto-paused #${id}: ${reason}`);
    const save = (fn, ...args) => (db && typeof db[fn] === 'function' ? db[fn](id, ...args).catch(() => { }) : null);
    await Promise.all([
        save('updateActiveExecutionProgress', null, 'paused'),
        save('toggleScheduledCampaignPause', true),
        save('setRunningCampaignPaused', true),
        save('setActiveExecutionPauseReason', reason), // F7: the dialog shows why, also after a reload
    ]);
    io.emit('execution_state_changed', { campaignId: id, state: 'paused', reason });
    io.emit('anti_ban_triggered', { campaignId: id, reason });
    io.emit('scheduled_campaigns_changed');
}

function sendWithAck(io, payload, timeoutMs = ackTimeoutFor(payload)) {
    return new Promise((resolve) => {
        const reqId = `sch_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        let settled = false;

        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            schedulerBus.removeListener('scheduler_msg_sent', onSent);
            schedulerBus.removeListener('scheduler_msg_error', onError);
            // C-12: no confirmation = UNCONFIRMED (it used to be reported as sent). Never retried.
            registerTimedOut(reqId, { io, campaignId: payload.campaignId, phone: payload.to });
            resolve({ success: false, unconfirmed: true, reason: `No confirmation from WhatsApp within ${Math.round(timeoutMs / 1000)}s` });
        }, timeoutMs);

        function onSent(data) {
            if (data?.reqId !== reqId) return;
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            schedulerBus.removeListener('scheduler_msg_sent', onSent);
            schedulerBus.removeListener('scheduler_msg_error', onError);
            resolve({ success: true });
        }

        function onError(data) {
            if (data?.reqId !== reqId) return;
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            schedulerBus.removeListener('scheduler_msg_sent', onSent);
            schedulerBus.removeListener('scheduler_msg_error', onError);
            resolve({ success: false, reason: data.error || 'Send failed', notOnWhatsApp: !!data.notOnWhatsApp });
        }

        schedulerBus.on('scheduler_msg_sent', onSent);
        schedulerBus.on('scheduler_msg_error', onError);

        debugLog(`[Scheduler] Emitting message. campaignId: ${payload.campaignId}`);
        emitToService(io, 'service_send_message', { ...payload, reqId, schedulerTracked: true });
    });
}

/**
 * runCampaign — Execute a single scheduled campaign
 */
/** Runs one scheduled campaign; it always leaves the sending queue at the end (also on errors). */
async function runCampaign(io, campaign, db, deps = {}) {
    try {
        return await runCampaignInner(io, campaign, db, deps);
    } finally {
        lane.release(String(campaign && campaign.id));
    }
}

async function runCampaignInner(io, campaign, db, deps = {}) {
    const sleep = deps.sleep || (ms => new Promise(r => setTimeout(r, ms)));
    const { id, name, message, target_type, target_id } = campaign;
    let startIndex = campaign.current_index || 0;
    let sentCount = campaign.sent_count || 0;
    let failCount = campaign.fail_count || 0;
    let skippedCount = 0; // blocklisted / not on WhatsApp (neither sent nor failed)

    console.log(`[Scheduler] Starting campaign #${id}: ${name}`);

    // Daily limit: shown at the start; when it is used up the gate waits for tomorrow (the campaign is
    // marked running at once, so the minute check does not pick it up again and again)
    const quota = await db.isDailyLimitReached().catch(() => ({ reached: false }));

    let windows = [];
    let offset = 0;
    let settings = {};
    let delayMinMs = SANE_DEFAULTS.DELAY_MIN;
    let delayMaxMs = SANE_DEFAULTS.DELAY_MAX;
    let respectWindows = true;

    try {
        settings = await db.getAllSettings();
        const globalMin = settings.scheduler_delay_min_ms;
        const globalMax = settings.scheduler_delay_max_ms;

        // Enterprise Unit Sanitization (seconds to ms helper)
        const sanitizeDelay = (val, fallback) => {
            const num = parseInt(val);
            if (isNaN(num) || num <= 0) return fallback;
            return num < 1000 ? num * 1000 : num;
        };

        const HARD_MIN_DELAY = MIN_DELAY_MS; // 5s absolute minimum for anti-ban safety
        // The campaign's own delay is stored in `delaymin` / `delaymax` (PostgreSQL lower-cases the
        // unquoted delayMin); recovery passes `delayMin`. The old `delay_min` column always holds its
        // 2000 ms default, so it is never used: without a campaign delay the Settings delay applies.
        const own = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '');
        const fallbackMin = sanitizeDelay(globalMin, SANE_DEFAULTS.DELAY_MIN);
        const fallbackMax = sanitizeDelay(globalMax, SANE_DEFAULTS.DELAY_MAX);
        delayMinMs = Math.max(HARD_MIN_DELAY, sanitizeDelay(own(campaign.delayMin, campaign.delaymin), fallbackMin));
        delayMaxMs = Math.max(delayMinMs + 1000, sanitizeDelay(own(campaign.delayMax, campaign.delaymax), fallbackMax));

        // Sending hours: the campaign's own (empty = Settings › sending hours, read live by the gate)
        windows = parseWindows(campaign.execution_windows || campaign.executionWindows);
        respectWindows = campaign.respect_execution_windows !== undefined && campaign.respect_execution_windows !== null
            ? !!Number(campaign.respect_execution_windows) || campaign.respect_execution_windows === true : true;

        offset = parseInt(settings.timezone_offset || 0);
    } catch (e) {
        console.warn('[Scheduler] Could not load delay/window settings, using defaults.', e);
    }

    // Init campaign state
    const stringId = String(id);
    const current = campaignState.get(stringId) || { paused: false, cancelled: false, consecutiveFailCount: 0 };
    campaignState.set(stringId, {
        ...current, delayMinMs, delayMaxMs, baseDelayMinMs: delayMinMs, baseDelayMaxMs: delayMaxMs, speed: 1,
        consecutiveFailCount: 0,
    });

    if (isCampaignCancelled(stringId)) {
        console.log(`[Scheduler] Campaign #${stringId} was cancelled before run started. Cleanup.`);
        clearCampaignState(stringId);
        return;
    }

    console.log(`[Scheduler] Starting campaign #${id}: "${name}" | Delay: ${delayMinMs}-${delayMaxMs}ms`);

    // Mark as running immediately to prevent duplicate execution
    await db.updateScheduledCampaignStatus(id, 'running', 0, 0);
    io.emit('scheduled_campaign_update', { id, status: 'running' });
    io.emit('scheduled_campaigns_changed');

    // ── Resolve recipients ────────────────────────────────────────────────────
    let targets = [];

    if (campaign._recoveredTargets) {
        targets = campaign._recoveredTargets;
    } else if (target_type === 'contact') {
        try {
            const contacts = await db.getCustomers();
            const contact = contacts.find(c => String(c.id) === String(target_id));
            if (contact) targets = [{
                name: contact.name,
                phone: contact.number,
                city: contact.city,
                companyName: contact.company_name || contact.companyName,
                address: contact.address,
                email: contact.email,
                lastPurchase: contact.last_purchase || contact.lastPurchase
            }];
        } catch (err) {
            console.error(`[Scheduler] Failed to resolve contact:`, err.message);
        }
    } else if (target_type === 'group') {
        try {
            const members = await db.getContactsByGroup(target_id);
            targets = members.map(c => ({
                name: c.name,
                phone: c.number,
                city: c.city,
                companyName: c.company_name || c.companyName,
                address: c.address,
                email: c.email,
                lastPurchase: c.last_purchase || c.lastPurchase
            }));
        } catch (err) {
            console.error(`[Scheduler] Failed to resolve group:`, err.message);
        }
    }

    if (targets.length === 0) {
        console.warn(`[Scheduler] Campaign #${id} has no valid targets. Marking as failed.`);
        await db.updateScheduledCampaignStatus(id, 'failed', 0, 0, 0);
        io.emit('scheduled_campaign_update', { id, status: 'failed' });
        io.emit('scheduled_campaigns_changed');
        io.emit('process_end', {
            id: String(id),
            source: 'scheduled_campaign',
            campaignId: id,
            status: 'failed',
            sent: 0,
            failed: 0,
            message: `Campaign "${name}" failed: no valid recipients found.`,
        });
        clearCampaignState(id);
        return;
    }

    // Sync the resolved total_recipients back to DB so UI stats correctly use it
    await db.updateScheduledCampaignStatus(id, 'running', 0, 0, targets.length);

    // Emit process_start enriched with delay and anti-ban info
    io.emit('process_start', {
        id: String(id),
        source: 'scheduled_campaign',
        campaignId: id,
        title: `📅 Scheduled: ${name}`,
        total: targets.length,
        current: startIndex,
        text: message,
        antiBan: {
            quota: { sent: quota.sent, limit: quota.limit, enabled: true }, // settings check inside isDailyLimitReached
            batch: { enabled: true, batchSize: 50 }, // Placeholder values from local settings below
            jitter: { enabled: true, min: delayMinMs / 1000, max: delayMaxMs / 1000 },
            windows: { enabled: respectWindows }
        }
    });

    // --- Persistence: Save to active_executions table ---
    try {
        await db.saveActiveExecution({
            id: id,
            type: 'scheduled',
            current_index: 0,
            total_count: targets.length,
            status: 'running',
            target_data: targets,
            payload: {
                name,
                message,
                delayMinMs,
                delayMaxMs,
                execution_windows: windows,
                respect_execution_windows: respectWindows ? 1 : 0,
                // media + template survive a restart (recovery used to continue with text only)
                template_id: campaign.template_id || null,
                media_path: campaign.media_path || null,
                media_type: campaign.media_type || null,
                attachments: campaign.attachments || [],
                policy: campaign.policy || null,
            }
        });
    } catch (e) {
        console.error(`[Scheduler] Failed to persist active execution for #${id}:`, e.message);
    }

    // Supports recovery/resume from a specific index if passed via _recoveredTargets or direct props
    if (campaign.startIndex !== undefined && campaign.startIndex !== null) {
        startIndex = parseInt(campaign.startIndex, 10) || 0;
        sentCount = campaign.sentCount || 0;
        failCount = campaign.failCount || 0;
        console.log(`[Scheduler] Resuming campaign #${id} from index ${startIndex}`);
    }

    // ── Duplicate Protection: Fetch already sent numbers but do not mutate targets array ──
    let sentNumbers = new Set();
    try {
        const alreadySentMessages = await db.getCampaignMessages(id);
        sentNumbers = new Set(alreadySentMessages.map(m => String(m.receiver_number || m.number)));
    } catch (e) {
        console.error(`[Scheduler] Failed to fetch existing messages for #${id}:`, e.message);
    }

    // Campaign rules (Settings › Campaign Rules + this campaign's overrides): who is left out, safety
    const rules = await campaignRules(campaign.policy);
    const sending = await sendingRules();
    // re-checked every few minutes during a long campaign (someone who orders on day 2 is left out)
    const live = createLiveRules({
        db,
        campaignId: campaign.parent_campaign_id || id,
        phones: targets.map((t) => phoneFormatter.formatNumber(t.phone || t.number)),
        policy: rules,
        refreshMinutes: sending.recheck_rules_minutes,
    });
    await live.init();
    const pacer = createPacer({ enabled: sending.adaptive_speed });
    const safetyState = { since: new Date(), count: 0 };
    let cursor = startIndex;

    // Finish-time estimate (ms timestamp) from the planner: remaining messages × current delays, batch
    // breaks and sending hours. Sent with every progress event so every open dashboard shows the same ETA.
    let etaAt = null;
    const refreshEta = (done) => {
        try {
            const st = campaignState.get(String(id)) || {};
            const left = Math.max(0, targets.length - done);
            if (left === 0) { etaAt = Date.now(); return; }
            const plan = planner.simulate({
                count: left,
                startAt: Date.now(),
                delayMinMs: (st.delayMinMs || delayMinMs) * pacer.factor,
                delayMaxMs: (st.delayMaxMs || delayMaxMs) * pacer.factor,
                batching: settings.enable_batching !== 'false' ? {
                    enabled: true,
                    min: parseInt(settings.batch_min || 30), max: parseInt(settings.batch_max || 50),
                    breakMinMs: parseInt(settings.break_min_ms || 120000), breakMaxMs: parseInt(settings.break_max_ms || 300000),
                } : null,
                windows: respectWindows ? windows : [],
                offsetMinutes: offset,
            });
            etaAt = plan.finishAt || null;
        } catch (e) { etaAt = null; }
    };
    const progress = (payload) => io.emit('process_update', etaAt ? { ...payload, etaAt } : payload);
    refreshEta(startIndex);

    // Everything that must be true before each send, in one place (core/messaging/send-flow.js)
    const gate = createGate({
        db, key: String(id), campaignId: id, name, engine: 'scheduled', resumed: startIndex > 0,
        windows, respectWindows,
        sleep,
        isCancelled: () => isCampaignCancelled(String(id)),
        isPaused: () => isCampaignPaused(String(id)),
        pauseForWhatsApp: (reason) => pauseScheduledForSafety(io, db, id, reason),
        emit: (state, msg, extra) => progress({
            id: String(id), source: 'scheduled_campaign', campaignId: id, current: cursor, statusDetail: state,
            type: state === 'active' ? 'info' : 'warning',
            ...(msg ? { message: msg } : {}),
            ...(extra.resumeAt ? { resumeAt: extra.resumeAt } : {}),
            ...(state === 'queued' ? { queuePosition: extra.position } : {}),
        }),
    });

    // One message for one contact: variables, then spintax
    const buildPayload = (target, currentText, extra = {}) => {
        const phone = phoneFormatter.formatNumber(target.phone || target.number);
        return {
            chatId: `${phone}@c.us`,
            text: parseSpintax(resolveVariables(currentText, target)),
            to: phone,
            contactName: target.name,
            contactId: null,
            city: target.city,
            companyName: target.companyName,
            address: target.address,
            email: target.email,
            lastPurchase: target.lastPurchase,
            mediaPath: campaign.media_path || null,
            mediaUrl: campaign.media_path || null,
            mediaType: campaign.media_type || null,
            attachments: campaign.attachments || [],
            templateId: campaign.template_id || null,
            campaignId: id,
            ...extra,
        };
    };

    // ── Send loop ──────────────────────────────────────────────────────────────
    const campaignIdString = String(id);
    const unconfirmedTracker = createUnconfirmedTracker();

    mainLoop: for (let i = startIndex; i < targets.length; i++) {
        // Check for cancellation first
        if (isCampaignCancelled(campaignIdString)) {
            console.log(`[Scheduler] Campaign #${id} was cancelled at item ${i + 1}.`);
            break;
        }

        cursor = i;
        // Pause, WhatsApp connection, sending hours, daily limit, sending queue: wait until all are fine
        // (re-checked after every wait, so nothing is sent while paused or outside the hours). False = cancelled.
        if (!(await gate.clear())) break;

        const target = targets[i];
        if (!target) continue;

        const rawPhone = target.phone || target.number;
        if (!rawPhone) continue;

        const cleanPhone = phoneFormatter.formatNumber(rawPhone);

        // Skip if already sent to this exact number in this campaign
        if (sentNumbers.has(String(cleanPhone)) || sentNumbers.has(String(rawPhone))) {
            console.log(`[Scheduler] Skipping already sent number: ${cleanPhone}`);
            db.updateActiveExecutionProgress(id, i + 1, 'running').catch(() => { });
            continue;
        }

        const chatId = `${cleanPhone}@c.us`;
        const displayName = target.name || cleanPhone;

        // Send blocklist: opted out (STOP) or known not to be on WhatsApp -> skip, no message, no failure
        const blocked = await checkBlocklist(db, cleanPhone);
        if (blocked) {
            skippedCount++;
            trackRecipient(db, { campaignId: id, phone: cleanPhone, name: target.name, status: 'skipped', skipReason: blocked.reason });
            progress({
                id: String(id), source: 'scheduled_campaign', campaignId: id, type: 'warning', current: i + 1, statusDetail: 'active',
                message: `⏭ Skipped ${displayName}: ${BLOCK_LABEL[blocked.reason] || blocked.reason}`,
                contactName: displayName, phone: cleanPhone,
            });
            db.updateActiveExecutionProgress(id, i + 1, 'running').catch(() => { });
            continue;
        }

        // Campaign rules: got a campaign recently / ordered recently / chatting right now -> skip
        const ruleSkip = await live.get(cleanPhone);
        if (ruleSkip) {
            skippedCount++;
            trackRecipient(db, { campaignId: id, phone: cleanPhone, name: target.name, status: 'skipped', skipReason: ruleSkip });
            progress({
                id: String(id), source: 'scheduled_campaign', campaignId: id, type: 'warning', current: i + 1, statusDetail: 'active',
                message: `⏭ Skipped ${displayName}: ${skipLabel(ruleSkip)}`,
                contactName: displayName, phone: cleanPhone,
            });
            db.updateActiveExecutionProgress(id, i + 1, 'running').catch(() => { });
            continue;
        }


        // Apply Live Content Update if exists
        const currentText = campaignState.get(campaignIdString)?.textOverride || message;


        // Crash safety (A-7): recovery skips a recipient that was in flight instead of re-sending
        if (typeof db.markActiveExecutionInFlight === 'function') {
            await db.markActiveExecutionInFlight(id, i).catch(() => { });
        }

        const result = await sendWithAck(io, buildPayload(target, currentText));

        const state = campaignState.get(campaignIdString);

        // Adaptive speed: slower when failures rise, back to normal after clean sends
        const speed = pacer.record(result.success ? 'sent' : result.notOnWhatsApp ? 'skipped' : (result.unconfirmed ? 'unconfirmed' : 'failed'));
        if (speed) {
            lane.update(String(id), { factor: speed.factor });
            progress({ id: String(id), source: 'scheduled_campaign', campaignId: id, type: speed.factor > 1 ? 'warning' : 'info', current: i + 1, message: speed.message, speedFactor: speed.factor });
        }

        // Safety rules (failed / not on WhatsApp / STOP shares): pause before the next send
        const unsafe = await safetyCheck(db, { campaignId: id, policy: rules, state: safetyState });
        if (unsafe) pauseScheduledForSafety(io, db, id, unsafe.message);

        // WhatsApp has no account for this number: remember it, skip it (no retry, not a failure streak)
        if (!result.success && result.notOnWhatsApp) {
            skippedCount++;
            await rememberNotOnWhatsApp(db, cleanPhone);
            trackRecipient(db, { campaignId: id, phone: cleanPhone, name: target.name, status: 'skipped', skipReason: 'not_on_whatsapp' });
            progress({
                id: String(id), source: 'scheduled_campaign', campaignId: id, type: 'warning', current: i + 1, statusDetail: 'active',
                message: `⏭ Skipped ${displayName}: ${BLOCK_LABEL.not_on_whatsapp}`,
                contactName: displayName, phone: cleanPhone,
            });
            db.updateActiveExecutionProgress(id, i + 1, 'running').catch(() => { });
            continue;
        }

        if (result.unconfirmed) trackRecipient(db, { campaignId: id, phone: cleanPhone, name: target.name, status: 'unconfirmed', error: result.reason });

        const pattern = unconfirmedTracker.record(result.success ? 'confirmed' : (result.unconfirmed ? 'unconfirmed' : 'failed'));
        if (pattern.shouldPause) {
            pauseScheduledForSafety(io, db, id, `${pattern.reason}. Check the WhatsApp connection, then resume.`);
            unconfirmedTracker.reset();
        }

        if (result.success) {
            sentCount++;
            state.consecutiveFailCount = 0;
            progress({
                id: String(id),
                source: 'scheduled_campaign',
                campaignId: id,
                message: `✅ Message sent to ${displayName || cleanPhone}`,
                contactName: displayName || cleanPhone || 'Unknown',
                phone: cleanPhone || 'Unknown',
                type: 'success',
                current: i + 1,
                statusDetail: 'active',
                antiBan: {
                    batchProgress: { current: state.sentSinceLastBreak || 0, total: state.nextBreakAt || 50 }
                }
            });

            // Update persistent progress
            db.updateActiveExecutionProgress(id, i + 1, 'running').catch(() => { });
        } else {
            failCount++;
            state.consecutiveFailCount = (state.consecutiveFailCount || 0) + 1;
            console.error(`[Scheduler] Send failed for ${cleanPhone}: ${result.reason}`);

            // Progress is saved for failures too (clears the in-flight marker; no re-send after a crash)
            db.updateActiveExecutionProgress(id, i + 1, 'running').catch(() => { });

            // An UNCONFIRMED send may already have been delivered: never retried (ban risk). A FAILED one gets
            // one more try after the main run, through the same gate (sending hours, limit, pause, queue).
            if (!result.unconfirmed && sending.retry_failed) {
                progress({
                    id: String(id),
                    source: 'scheduled_campaign',
                    campaignId: id,
                    message: `Retry scheduled for ${displayName} (after the run, in ${sending.retry_after_minutes} min)`,
                    type: 'warning'
                });
            }

            progress({
                id: String(id),
                source: 'scheduled_campaign',
                campaignId: id,
                message: `❌ Failed to send to ${displayName || cleanPhone}: ${result.reason}`,
                contactName: displayName || cleanPhone || 'Unknown',
                phone: cleanPhone || 'Unknown',
                type: 'error',
                current: i + 1,
                statusDetail: 'active'
            });

            // Anti-ban intelligence: auto-pause on 3 consecutive failures
            if (state.consecutiveFailCount >= 3) {
                console.warn(`[Scheduler] Anti-ban triggered for #${id}: too many failures.`);
                state.consecutiveFailCount = 0;
                pauseScheduledForSafety(io, db, id, 'Several messages in a row failed. Check the message text and the contact numbers, then resume.');
                io.emit('anti_ban_triggered', {
                    campaignId: id,
                    reason: 'পরপর বেশ কয়েকটি মেসেজ ফেইল হয়েছে। হোয়াটসঅ্যাপ একাউন্ট সুরক্ষা নিশ্চিত করতে প্রসেসটি পজ করা হয়েছে। আপনার মেসেজের টেক্সট বা কন্টাক্ট নাম পরিবর্তন করা উচিত কি না তা একবার যাচাই করে দেখুন।'
                });
            }
        } // This closes the `else` block.

        refreshEta(i + 1);

        // Human-like delay between messages (skip after the last one)
        if (i < targets.length - 1 && !isCampaignCancelled(campaignIdString)) {
            const currentMin = Math.round(Number(state.delayMinMs || delayMinMs) * pacer.factor);
            const currentMax = Math.round(Number(state.delayMaxMs || delayMaxMs) * pacer.factor);

            const enableJitter = settings.enable_jitter !== 'false';
            if (enableJitter) {
                debugLog(`[Scheduler] #${id} waiting ${currentMin}-${currentMax}ms before next msg`);

                const delayValue = (Math.random() * (currentMax - currentMin) + currentMin);
                const jitterExpiresAt = Date.now() + delayValue;

                // Fetch fresh quota
                const currentQuota = await db.isDailyLimitReached();

                progress({
                    id: String(id),
                    source: 'scheduled_campaign',
                    campaignId: id,
                    message: `⏳ Simulating human behavior... (${(delayValue / 1000).toFixed(1)}s)`,
                    statusDetail: 'jitter_wait',
                    current: i + 1,
                    antiBan: {
                        jitter: {
                            current: (delayValue / 1000).toFixed(1),
                            expiresAt: jitterExpiresAt
                        },
                        batchProgress: { current: state.sentSinceLastBreak || 0, total: state.nextBreakAt || 50 },
                        quota: {
                            sent: currentQuota.sent,
                            limit: currentQuota.limit
                        }
                    }
                });

                // wait exactly the time the dashboard was told (it used to draw a second random delay)
                await interruptibleHumanDelay(id, delayValue, delayValue, io, i + 1);
            }

            // 🌿 Dynamic Batch Silent Break Integration for Scheduler
            const enableBatching = settings.enable_batching !== 'false';
            if (enableBatching) {
                const bMin = parseInt(settings.batch_min || 30);
                const bMax = parseInt(settings.batch_max || 50);
                const brkMin = parseInt(settings.break_min_ms || 120000);
                const brkMax = parseInt(settings.break_max_ms || 300000);

                const isTest = process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;
                // Ensure sane minimum for batching (Minimum 5 messages per batch for anti-ban, 1 for tests)
                const SAFE_BATCH_MIN = isTest ? bMin : Math.max(5, bMin);
                const SAFE_BATCH_MAX = isTest ? bMax : Math.max(SAFE_BATCH_MIN + 5, bMax);

                if (!state.sentSinceLastBreak) state.sentSinceLastBreak = 0;
                if (!state.nextBreakAt) state.nextBreakAt = Math.floor(Math.random() * (SAFE_BATCH_MAX - SAFE_BATCH_MIN + 1)) + SAFE_BATCH_MIN;

                state.sentSinceLastBreak++;

                if (state.sentSinceLastBreak >= state.nextBreakAt) {
                    const breakTime = Math.floor(Math.random() * (brkMax - brkMin + 1)) + brkMin;
                    const breakMins = Math.round(breakTime / 60000);

                    console.log(`[Scheduler] Batch limit reached for #${id}. Taking a silent break for ${breakMins} mins.`);

                    progress({
                        id: String(id),
                        source: 'scheduled_campaign',
                        campaignId: id,
                        message: `☕ Anti-Ban Break: সিস্টেম এখন ${breakMins} মিনিটের বিশ্রাম নিচ্ছে...`,
                        type: 'warning',
                        current: i + 1,
                        statusDetail: 'batch_break',
                        breakEndsAt: Date.now() + breakTime
                    });

                    // Use interruptible delay for the break too
                    const breakStart = Date.now();
                    let breakWaitOffset = 0;
                    let logsSentInBreak = false;
                    while (Date.now() - (breakStart + breakWaitOffset) < breakTime) {
                        if (isCampaignCancelled(campaignIdString)) break;

                        const remaining = Math.max(0, breakTime - (Date.now() - (breakStart + breakWaitOffset)));

                        // Sync UI countdown during break
                        progress({
                            id: String(id),
                            source: 'scheduled_campaign',
                            campaignId: id,
                            statusDetail: 'batch_break',
                            current: i + 1,
                            breakEndsAt: Date.now() + remaining
                        });

                        if (isCampaignPaused(id)) {
                            const payload = {
                                id: String(id),
                                campaignId: id,
                                statusDetail: 'paused',
                                current: i + 1,
                                breakEndsAt: Date.now() + remaining
                            };

                            if (!logsSentInBreak) {
                                payload.message = '⏸ Campaign Paused (During Batch Break).';
                                payload.type = 'warning';
                                logsSentInBreak = true;
                            }

                            progress(payload);

                            const heartbeat = (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined) ? 10 : 1000;
                            await new Promise(r => setTimeout(r, heartbeat));
                            breakWaitOffset += heartbeat;
                            continue;
                        } else if (logsSentInBreak) {
                            logsSentInBreak = false; // Reset for next pause during same break
                        }
                        const heartbeat = (process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined) ? 10 : 1000;
                        await new Promise(r => setTimeout(r, heartbeat));
                    }

                    // Reset
                    state.sentSinceLastBreak = 0;
                    state.nextBreakAt = Math.floor(Math.random() * (bMax - bMin + 1)) + bMin;

                    if (!isCampaignCancelled(id)) {
                        progress({
                            id: String(id),
                            source: 'scheduled_campaign',
                            campaignId: id,
                            message: `🚀 বিরতি শেষ, আবার শুরু হচ্ছে...`,
                            type: 'info',
                            current: i + 1
                        });

                        // 🛡️ Post-Break Jitter: Derived 100% from your configured jitter range
                        const pulseMin = Math.max(2000, delayMinMs / 2);
                        const pulseMax = Math.max(5000, delayMaxMs / 2);
                        const postBreakPulse = Math.floor(Math.random() * (pulseMax - pulseMin + 1)) + pulseMin;

                        const pulseStart = Date.now();
                        let pulseWaitOffset = 0;
                        while (Date.now() - (pulseStart + pulseWaitOffset) < postBreakPulse) {
                            const state = campaignState.get(campaignIdString);
                            if (state?.cancelled) {
                                break;
                            }
                            if (state?.paused) {
                                await new Promise(r => setTimeout(r, 1000));
                                pulseWaitOffset += 1000;
                                continue;
                            }
                            await new Promise(r => setTimeout(r, 1000));
                        }
                        if (isCampaignCancelled(campaignIdString)) break mainLoop;
                    }


                }
            }
        }
    }

    // ── Retry: one more try for FAILED sends, through the same gate ─────────────
    if (!isCampaignCancelled(id) && sending.retry_failed) {
        const candidates = await retryCandidates(db, id, targets);
        if (candidates.length) {
            await runRetryPass({
                gate, candidates, db, afterMinutes: sending.retry_after_minutes,
                isCancelled: () => isCampaignCancelled(String(id)),
                sendOne: (t) => sendWithAck(io, buildPayload(t, campaignState.get(campaignIdString)?.textOverride || message, { isRetry: true })),
                onOutcome: async (t, r) => {
                    const phone = phoneFormatter.formatNumber(t.phone || t.number);
                    if (r.success) { sentCount++; failCount = Math.max(0, failCount - 1); }
                    else if (r.notOnWhatsApp) await rememberNotOnWhatsApp(db, phone);
                    progress({
                        id: String(id), source: 'scheduled_campaign', campaignId: id, statusDetail: 'retry', type: r.success ? 'success' : 'error',
                        message: r.success ? `✅ Retry sent: ${t.name || phone}` : `Retry failed: ${t.name || phone} (${r.reason || 'Send Error'})`,
                        contactName: t.name || phone, phone,
                    });
                },
                delayMs: () => Math.round((delayMinMs + Math.random() * (delayMaxMs - delayMinMs)) * pacer.factor),
                emit: (m) => progress({ id: String(id), source: 'scheduled_campaign', campaignId: id, type: 'info', statusDetail: 'retry', message: m }),
                sleep,
            });
        }
    }

    // ── Finalize ───────────────────────────────────────────────────────────────
    const wasCancelled = isCampaignCancelled(id);
    const finalStatus = wasCancelled ? 'cancelled' : (sentCount === 0 ? 'failed' : 'completed');

    // 🔥 Batch-Optimized Cancel Pre-Insertion (Smart Resend Logic)
    if (wasCancelled) {
        const processedCount = sentCount + failCount + skippedCount; // skipped numbers are not resent
        if (processedCount < targets.length) {
            const remainingTargets = targets.slice(processedCount);
            try {
                console.log(`[Scheduler] Processing ${remainingTargets.length} unsent targets for Smart Resend...`);
                await db.bulkInsertCancelledMessages(id, remainingTargets, campaign.template_id || null);
                // Atomically increment without zeroing out or racing against the bulk insertions
                await db.incrementCampaignFailCount(id, remainingTargets.length).catch(() => { });
                failCount += remainingTargets.length; // Ensure UI progress bar syncs failed count (in-memory only for WebSocket)
            } catch (err) {
                console.error(`[Scheduler] Failed to bulk insert cancelled messages:`, err);
            }
        }
    }

    const skipFailOverride = wasCancelled && ((sentCount + failCount - (wasCancelled ? targets.slice(sentCount + failCount).length : 0)) < targets.length);
    if (!skipFailOverride) {
        await db.updateScheduledCampaignStatus(id, finalStatus, sentCount, failCount, targets.length);
    } else {
        await db.updateScheduledCampaignStatus(id, finalStatus, sentCount, 0, targets.length); // Avoid overwriting atomic additions
        const actualBroadcastFails = failCount - (targets.slice(sentCount + (failCount - targets.slice(sentCount + failCount).length)).length);
        if (actualBroadcastFails > 0) {
            await db.incrementCampaignFailCount(id, actualBroadcastFails).catch(() => { });
        }
    }

    io.emit('process_end', {
        id: String(id),
        source: 'scheduled_campaign',
        campaignId: id,
        status: wasCancelled ? 'failed' : finalStatus, // UI treats cancelled as 'failed' color
        sent: sentCount,
        failed: failCount,
        message: wasCancelled
            ? `Campaign "${name}" stopped. ${failCount - (sentCount === 0 && failCount > 0 ? failCount : 0)} unsent numbers marked for Smart Resend.`
            : failCount === 0
                ? `✅ Campaign "${name}" completed — ${sentCount} messages sent.`
                : `Campaign "${name}" done — ${sentCount} sent, ${failCount} failed.`,
        skipped: skippedCount,
    });
    if (skippedCount > 0) console.log(`[Scheduler] Campaign #${id}: ${skippedCount} numbers skipped (opted out / not on WhatsApp).`);

    io.emit('scheduled_campaign_update', { id, status: finalStatus, sent_count: sentCount, fail_count: failCount });
    io.emit('scheduled_campaigns_changed');

    // Remove from persistence
    await db.removeActiveExecution(id).catch(() => { });

    clearCampaignState(id);

    console.log(`[Scheduler] Campaign #${id} "${name}" → ${finalStatus}. Sent: ${sentCount}, Failed: ${failCount}`);
}


/**
 * A recurring campaign starts: create its next occurrence (pending, same settings). Occurrences missed while
 * the server was off are skipped (never sent in a burst). The unique series index makes this safe to repeat.
 */
async function scheduleNextOccurrence(io, campaign, settings = {}) {
    const rule = recurrence.normalizeRule(campaign.recurrence);
    if (!rule || !campaign.scheduled_at) return null;
    const off = parseInt(settings.timezone_offset, 10) || 0;
    const anchor = rule.anchor ? new Date(rule.anchor) : new Date(campaign.scheduled_at);
    let index = parseInt(campaign.series_index, 10) || 0;
    let next = recurrence.nextOccurrence(rule, new Date(campaign.scheduled_at), { anchor, index, offsetMinutes: off });
    for (let guard = 0; next && next.getTime() <= Date.now() + 60000 && guard < 1000; guard++) {
        index++;
        next = recurrence.nextOccurrence(rule, next, { anchor, index, offsetMinutes: off });
    }
    if (!next) {
        console.log(`[Scheduler] Series of #${campaign.id} ends with this run (${recurrence.describe(rule)}).`);
        return null;
    }
    const newId = await scheduleRepo.createNextOccurrence(campaign, next);
    if (newId) {
        console.log(`[Scheduler] Next run of "${campaign.name}" scheduled for ${next.toISOString()} (#${newId}).`);
        io.emit('scheduled_campaigns_changed');
    }
    return newId;
}

/**
 * initScheduler — Starts the cron job. Call this once at server startup.
 */
function initScheduler(io, db) {
    cron.schedule('* * * * *', async () => {
        try {
            const settings = await db.getAllSettings();
            debugLog(`[Scheduler] Checking due campaigns...`);

            const dueCampaigns = await db.getDueCampaigns();
            if (dueCampaigns.length === 0) return;

            console.log(`[Scheduler] Found ${dueCampaigns.length} due campaign(s). Firing...`);

            for (const campaign of dueCampaigns) {
                // Recurring campaign: create the next occurrence before this one starts
                await scheduleNextOccurrence(io, campaign, settings).catch((e) => console.error(`[Scheduler] next occurrence of #${campaign.id}:`, e.message));
                runCampaign(io, campaign, db).catch(e => console.error(`[Scheduler] runCampaign error:`, e));
            }
        } catch (err) {
            console.error('[Scheduler] Cron tick error:', err.message);
        }
    });

    console.log('[Scheduler] ✅ Campaign scheduler initialized — window tracking active.');
}

/**
 * Resolve {{variable}} and [Tag] placeholders in text using contact data
 */
function resolveVariables(text, contact) {
    if (!text) return '';
    let resolved = text;

    const data = {
        name: contact.name || '',
        first_name: (contact.name || '').split(' ')[0],
        phone: contact.phone || contact.number || '',
        number: contact.phone || contact.number || '',
        date: new Date().toLocaleDateString(),
        time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
        city: contact.city || '',
        company: contact.companyName || contact.company_name || '',
        group: contact.group_name || '',
        email: contact.email || ''
    };

    // Standard Handlebars style {{name}}
    for (const [key, value] of Object.entries(data)) {
        const regex = new RegExp(`{{${key}}}`, 'gi');
        resolved = resolved.replace(regex, value);
    }

    // Legacy format [Name] support
    for (const [key, value] of Object.entries(data)) {
        const legacyKey = key.charAt(0).toUpperCase() + key.slice(1);
        const regex = new RegExp(`\\[${legacyKey}\\]`, 'gi');
        resolved = resolved.replace(regex, value);
    }

    return resolved;
}

/**
 * Parse {option1|option2|option3} spintax format
 */
function parseSpintax(text) {
    if (!text) return '';
    return text.replace(/{([^{}]+)}/g, (match, options) => {
        const choices = options.split('|');
        return choices[Math.floor(Math.random() * choices.length)];
    });
}

module.exports = {
    initScheduler,
    scheduleNextOccurrence,
    runCampaign,
    setCampaignPaused,
    setCampaignCancelled,
    pauseScheduledForSafety,
    updateCampaignDelay,
    setCampaignSpeed,
    updateScheduledContent,
    MIN_DELAY_MS,
    clearCampaignState,
    getActiveExecutionState: () => {
        for (const [id, state] of campaignState.entries()) {
            if (!state.cancelled) return { id, ...state };
        }
        return null;
    },
    recoverScheduledCampaign: async (io, db, exe) => {
        console.log(`[Scheduler] Recovering scheduled campaign #${exe.id} from index ${exe.current_index}`);

        // Re-construct the minimal campaign object needed for runCampaign
        const campaign = {
            id: exe.id,
            name: exe.payload.name,
            message: exe.payload.message,
            delayMin: exe.payload.delayMinMs,
            delayMax: exe.payload.delayMaxMs,
            execution_windows: exe.payload.execution_windows,
            respect_execution_windows: exe.payload.respect_execution_windows,
            template_id: exe.payload.template_id || null,
            media_path: exe.payload.media_path || null,
            media_type: exe.payload.media_type || null,
            attachments: exe.payload.attachments || [],
            policy: exe.payload.policy || null,
            // A-7: skip a recipient that was in flight during the crash (never re-send)
            startIndex: recoveryStartIndex(exe),
            sentCount: exe.current_index, // Approximating based on index
            failCount: 0,
            _recoveredTargets: exe.target_data // We can inject targets to skip resolution
        };

        // We need to slightly adjust runCampaign to accept pre-resolved targets
        // or we just let it resolve normally and use the index.
        // Let's modify runCampaign to check for _recoveredTargets.
        if (exe.status === 'paused') setCampaignPaused(String(exe.id), true); // stays paused after a restart
        return runCampaign(io, campaign, db);
    }
};
