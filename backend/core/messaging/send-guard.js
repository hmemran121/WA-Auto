/**
 * send-guard.js — honest campaign sending (Phase A-7 / audit C-12). Shared by campaign-service.js
 * (instant) and scheduler.js (scheduled).
 *
 *  - No ACK from the worker within the timeout = UNCONFIRMED, never "sent". (It used to resolve
 *    { success: true }, so a dead WhatsApp session reported 100% delivered.)
 *  - Unconfirmed sends are never retried automatically: the message may have gone out, and a second
 *    copy risks a ban. A confirmation that arrives late is logged and shown to the dashboard.
 *  - A campaign pauses itself after 3 unconfirmed sends in a row, or > 20% of the last 20, and before
 *    sending at all when the WhatsApp session is not ready.
 *  - Media gets a longer timeout than text.
 */
'use strict';

const schedulerBus = require('../../schedulerBus');

const TEXT_TIMEOUT_MS = 30 * 1000;
const MEDIA_TIMEOUT_MS = 90 * 1000;
const LATE_CONFIRMATION_WINDOW_MS = 10 * 60 * 1000;

const isTestEnv = () => process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;

/** Timeout for one send: media takes longer to upload than text. */
const ackTimeoutFor = (payload = {}) => {
    const hasMedia = (Array.isArray(payload.attachments) && payload.attachments.length > 0) || !!payload.mediaPath || !!payload.mediaUrl;
    return hasMedia ? MEDIA_TIMEOUT_MS : TEXT_TIMEOUT_MS;
};

// ── WhatsApp readiness (provided by server.js from the worker's last status) ──────────────────
let waStateProvider = null;

/** server.js registers () => hub.waStatus.state (socket/hub-state.js) */
const setWhatsAppStateProvider = (fn) => { waStateProvider = typeof fn === 'function' ? fn : null; };

const NOT_READY_STATES = new Set(['qr', 'error', 'auth_failure', 'disconnected', 'initial', 'loading']);

/** True unless the worker's last known state says it cannot send. Without a provider (tests) -> true. */
const isWhatsAppReady = () => {
    if (!waStateProvider) return true;
    const state = waStateProvider();
    return !NOT_READY_STATES.has(String(state || 'disconnected'));
};

// ── Unconfirmed-send pattern detector (one per running campaign) ──────────────────────────────
const createUnconfirmedTracker = ({ consecutiveLimit = 3, windowSize = 20, maxRatio = 0.2 } = {}) => {
    let consecutive = 0;
    const window = [];
    return {
        /** @param {'confirmed'|'failed'|'unconfirmed'} outcome */
        record(outcome) {
            const unconfirmed = outcome === 'unconfirmed';
            consecutive = unconfirmed ? consecutive + 1 : 0;
            window.push(unconfirmed);
            if (window.length > windowSize) window.shift();
            const ratio = window.filter(Boolean).length / window.length;
            if (consecutive >= consecutiveLimit) {
                return { shouldPause: true, reason: `${consecutive} messages in a row were not confirmed by WhatsApp` };
            }
            if (window.length >= windowSize && ratio > maxRatio) {
                return { shouldPause: true, reason: `${Math.round(ratio * 100)}% of the last ${windowSize} messages were not confirmed by WhatsApp` };
            }
            return { shouldPause: false, reason: null };
        },
        reset() { consecutive = 0; window.length = 0; },
    };
};

// ── Late confirmations for sends that already timed out ──────────────────────────────────────
const timedOut = new Map(); // reqId -> { io, campaignId, phone, at }
let lateListenerInstalled = false;

const installLateListener = () => {
    if (lateListenerInstalled) return;
    lateListenerInstalled = true;
    schedulerBus.on('scheduler_msg_sent', (data) => {
        const entry = data && timedOut.get(data.reqId);
        if (!entry) return;
        timedOut.delete(data.reqId);
        console.log(`[SendGuard] Late WhatsApp confirmation for campaign ${entry.campaignId} -> ${entry.phone} (counted as unconfirmed; not re-sent).`);
        if (entry.io) {
            entry.io.emit('process_update', {
                id: String(entry.campaignId),
                campaignId: entry.campaignId,
                type: 'info',
                message: `ℹ️ Late confirmation: message to ${entry.phone} was delivered after the timeout.`,
                lateConfirmation: { phone: entry.phone },
            });
        }
    });
};

/** Remember a timed-out send so a late confirmation can be reported. */
const registerTimedOut = (reqId, info) => {
    installLateListener();
    timedOut.set(reqId, { ...info, at: Date.now() });
    const cutoff = Date.now() - LATE_CONFIRMATION_WINDOW_MS;
    for (const [k, v] of timedOut) if (v.at < cutoff) timedOut.delete(k);
};

/** Recovery start index: a recipient that was in flight during a crash is skipped, never re-sent. */
const recoveryStartIndex = (exe) => {
    if (exe && exe.in_flight_index !== null && exe.in_flight_index !== undefined) return Number(exe.in_flight_index) + 1;
    return Number(exe && exe.current_index) || 0;
};

// ── Send blocklist (opt-out / not on WhatsApp) ───────────────────────────────────────────────
const BLOCK_LABEL = {
    opt_out: 'asked not to be messaged (STOP)',
    not_on_whatsapp: 'not on WhatsApp',
    manual: 'on the blocklist',
};

/** { reason } when the campaign must skip this number. A lookup error never blocks a send. */
const checkBlocklist = async (db, phone) => {
    if (!db || typeof db.isNumberBlocked !== 'function') return null;
    try { return await db.isNumberBlocked(phone); } catch (e) { return null; }
};

/** Remembers a number WhatsApp has no account for (campaigns skip it for 60 days). */
const rememberNotOnWhatsApp = async (db, phone) => {
    if (!db || typeof db.addToSendBlocklist !== 'function') return;
    try { await db.addToSendBlocklist(phone, 'not_on_whatsapp', null); } catch (e) {
        console.warn('[SendGuard] Could not remember not-on-WhatsApp number:', e.message);
    }
};

// ── Daily quota: wait for tomorrow instead of stopping ──────────────────────────────────────
/**
 * Waits while today's campaign quota is used up (polls every `pollMs`), so a long campaign carries on
 * the next day instead of ending with the rest unsent. Returns false when cancelled while waiting.
 * onWait(quota) is called once when the wait starts, onResume() when it ends.
 */
const waitForDailyQuota = async ({ db, isCancelled = () => false, onWait, onResume, pollMs } = {}) => {
    if (!db || typeof db.isDailyLimitReached !== 'function') return true;
    let quota;
    try { quota = await db.isDailyLimitReached(); } catch (e) { return true; }
    if (!quota || !quota.reached) return true;
    if (onWait) onWait(quota);
    const step = isTestEnv() ? 5 : 3000;
    const poll = pollMs || (isTestEnv() ? 20 : 60000);
    let waited = 0;
    for (;;) {
        if (isCancelled()) return false;
        await new Promise((r) => setTimeout(r, step));
        waited += step;
        if (waited < poll) continue;
        waited = 0;
        try { quota = await db.isDailyLimitReached(); } catch (e) { quota = { reached: false }; }
        if (!quota || !quota.reached) break;
    }
    if (onResume) onResume();
    return true;
};

/** Campaign tracking for outcomes the hub's send-result handler never sees (skipped, unconfirmed). */
const trackRecipient = (db, data) => {
    if (!db || typeof db.recordCampaignRecipient !== 'function' || !data || !data.campaignId) return;
    db.recordCampaignRecipient(data).catch((e) => console.warn('[SendGuard] recipient tracking:', e.message));
};

// ── Campaign rules (Settings › Campaign Rules, core/messaging/campaign-policy.js) ─────────────────
const campaignPolicy = require('./campaign-policy');
const { SKIP_LABELS } = require('./audience-guard');

/** The policy for one campaign: the global rules with the campaign's own overrides. */
const campaignRules = async (override) => {
    try { return campaignPolicy.mergeForCampaign(await campaignPolicy.getPolicy(), override); } catch (e) { return campaignPolicy.normalize({}); }
};

/** Map phone → reason for numbers the frequency rules leave out (empty when unavailable). */
const audienceExclusions = async (db, { campaignId, phones, policy }) => {
    if (!db || typeof db.campaignAudienceExclusions !== 'function') return new Map();
    try { return await db.campaignAudienceExclusions({ campaignId, phones, policy }); } catch (e) {
        console.warn('[SendGuard] audience rules not applied:', e.message);
        return new Map();
    }
};

/**
 * Safety check, called by the engines after each send. Every `check_every` sends it looks at the campaign's
 * outcomes since `state.since`; on a passed limit it returns the finding (and lowers the daily limit when
 * the policy says so) and restarts the window, so a resumed campaign is judged on its new sends.
 * state: { since: Date, count: number } (kept by the engine).
 */
const safetyCheck = async (db, { campaignId, policy, state }) => {
    if (!policy || !policy.safety.enabled || !campaignId || !db || typeof db.campaignHealth !== 'function') return null;
    state.count = (state.count || 0) + 1;
    if (state.count < policy.safety.check_every) return null;
    state.count = 0;
    let hit = null;
    try { hit = await db.campaignHealth({ campaignId, policy, since: state.since }); } catch (e) { return null; }
    if (!hit) return null;
    state.since = new Date();
    if (typeof db.lowerDailyLimitForSafety === 'function') {
        const lowered = await db.lowerDailyLimitForSafety({ policy, campaignId, reason: hit.message }).catch(() => null);
        if (lowered) hit.message += ` Daily limit lowered to ${lowered}.`;
    }
    return hit;
};

/** Label for a skip reason (blocklist or campaign rules). */
const skipLabel = (reason) => BLOCK_LABEL[reason] || SKIP_LABELS[reason] || reason;

module.exports = {
    campaignRules,
    audienceExclusions,
    safetyCheck,
    skipLabel,
    TEXT_TIMEOUT_MS,
    BLOCK_LABEL,
    waitForDailyQuota,
    trackRecipient,
    checkBlocklist,
    rememberNotOnWhatsApp,
    MEDIA_TIMEOUT_MS,
    ackTimeoutFor,
    isTestEnv,
    setWhatsAppStateProvider,
    isWhatsAppReady,
    createUnconfirmedTracker,
    registerTimedOut,
    recoveryStartIndex,
    _timedOut: timedOut,
};
