'use strict';
/**
 * Send flow (2026-12-04): what BOTH campaign engines check around every message, written once.
 * scheduler.js (scheduled campaigns) and campaign-service.js ("Send now", follow-ups, resends) used to keep
 * their own copies, and the copies drifted apart (sending hours, pause, retries). Now:
 *
 *   gate        right before each send: cancelled? paused? WhatsApp connected? inside sending hours?
 *               daily limit left? our turn in the sending queue? It waits (and says why) until all are
 *               true, and after ANY wait it checks everything again — so a campaign never sends one
 *               message while paused, outside its hours or over the limit.
 *   hours       a campaign's own sending hours when it has them, else Settings › sending hours; the
 *               Settings master switch turns them all off. Re-read on every check (changes apply live).
 *   pacer       adaptive speed: delays grow when failures rise, and go back to normal after clean sends.
 *   live rules  frequency cap / recent order / active chat are re-checked during a long campaign, not
 *               only at its start (someone who orders on day 2 of a 5-day campaign is left out).
 *   retry       a FAILED send gets one more try after the main run, through the same gate. An UNCONFIRMED
 *               send is never retried (it may have arrived: a second copy risks a ban). Failed recipients
 *               are read from campaign_recipients, so retries survive a restart.
 *
 * Settings live in Settings › Campaign Rules › Sending (campaign-policy.js `sending`).
 */
const windowHelper = require('../../utils/windowHelper');
const phoneFormatter = require('../../utils/phoneFormatter');
const lane = require('./send-lane');
const campaignPolicy = require('./campaign-policy');
const { isWhatsAppReady, audienceExclusions, checkBlocklist } = require('./send-guard');

const isTestEnv = () => process.env.NODE_ENV === 'test' || process.env.JEST_WORKER_ID !== undefined;
const realSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── sending hours ───────────────────────────────────────────────────────────────────────────────
const HHMM = /^\d{1,2}:\d{2}$/;
const validWindow = (w) => w && HHMM.test(String(w.start)) && HHMM.test(String(w.end));
const parseWindows = (v) => {
    let list = v;
    if (typeof v === 'string') { try { list = JSON.parse(v || '[]'); } catch (e) { list = []; } }
    return Array.isArray(list) ? list.filter(validWindow) : [];
};

/**
 * The sending hours that apply to a campaign: none when it ignores hours or the Settings master switch is
 * off; its own hours when it has some; otherwise Settings › sending hours.
 */
const effectiveWindows = (settings = {}, campaignWindows, respect = true) => {
    if (!respect || settings.enable_windows === 'false') return [];
    const own = parseWindows(campaignWindows);
    return own.length ? own : parseWindows(settings.execution_windows);
};

/** { isOpen, nextOpeningAt, msUntilOpen, currentEvaluationTime } for a campaign right now. */
const hoursStatus = (settings = {}, campaignWindows, respect = true) => {
    const list = effectiveWindows(settings, campaignWindows, respect);
    if (!list.length) return { isOpen: true, msUntilOpen: 0 };
    return windowHelper.getWindowStatus(list, parseInt(settings.timezone_offset, 10) || 0) || { isOpen: true, msUntilOpen: 0 };
};

// ── gate ────────────────────────────────────────────────────────────────────────────────────────
const RESUME_MESSAGES = {
    paused: '▶ Campaign resumed. Continuing...',
    window_wait: '🕒 Sending hours started. Continuing...',
    quota_wait: '▶ New day: continuing the campaign.',
    queued: '▶ Our turn in the sending queue. Sending now...',
};

/**
 * One gate per running campaign.
 * opts: { db, key, campaignId, name, engine, isCancelled(), isPaused(), pauseForWhatsApp(reason),
 *         emit(state, message, extra), windows, respectWindows, resumed, sleep }
 * emit is called once per state change: state ∈ paused | window_wait | quota_wait | queued | active.
 * gate.clear() → true (send now) or false (cancelled). gate.close() leaves the sending queue.
 */
const createGate = (opts) => {
    const { db, key, isCancelled = () => false, isPaused = () => false, pauseForWhatsApp = () => { }, emit = () => { } } = opts;
    const sleep = opts.sleep || realSleep;
    const test = isTestEnv();
    const TICK = test ? 5 : 1000;
    const HOURS_POLL = test ? 5 : 3000;
    const QUOTA_POLL = test ? 20 : 60000;
    let windows = opts.windows;
    let respect = opts.respectWindows !== undefined ? !!opts.respectWindows : true;
    let state = null;
    let quotaRecheckAt = 0;
    let lastQuota = null;

    lane.register(key, { campaignId: opts.campaignId ?? null, name: opts.name || null, engine: opts.engine || null, resumed: !!opts.resumed });

    const setState = (next, message, extra = {}) => {
        if (next === state) return;
        const prev = state;
        state = next;
        lane.update(key, { state: next, resumeAt: extra.resumeAt || null });
        const text = next === 'active' ? (RESUME_MESSAGES[prev] || null) : message;
        try { emit(next, text, { ...extra, previous: prev }); } catch (e) { /* the dashboard is best effort */ }
    };

    const settingsNow = async () => {
        try { return (db && typeof db.getAllSettings === 'function' ? await db.getAllSettings() : {}) || {}; } catch (e) { return {}; }
    };

    const clear = async () => {
        for (;;) {
            if (isCancelled()) return false;

            if (isPaused()) {
                lane.yieldTurn(key);
                setState('paused', '⏸ Campaign paused. Waiting for resume...');
                await sleep(TICK);
                continue;
            }

            if (!isWhatsAppReady()) {
                pauseForWhatsApp('WhatsApp is not connected. Reconnect it, then resume the campaign.');
                if (!isPaused()) { await sleep(TICK); } // the engine did not pause: wait and look again
                continue;
            }

            const settings = await settingsNow();
            const hours = hoursStatus(settings, windows, respect);
            if (!hours.isOpen) {
                lane.yieldTurn(key);
                const at = hours.nextOpeningAt ? ` Resumes at ${hours.nextOpeningAt}.` : '';
                setState('window_wait', `⏸ Outside sending hours${hours.currentEvaluationTime ? ` (now ${hours.currentEvaluationTime})` : ''}.${at}`,
                    { resumeAt: hours.msUntilOpen ? Date.now() + hours.msUntilOpen : null });
                await sleep(HOURS_POLL);
                continue;
            }

            if (Date.now() >= quotaRecheckAt || !lastQuota || !lastQuota.reached) {
                try { lastQuota = db && typeof db.isDailyLimitReached === 'function' ? await db.isDailyLimitReached() : null; } catch (e) { lastQuota = null; }
                quotaRecheckAt = Date.now() + QUOTA_POLL;
            }
            if (lastQuota && lastQuota.reached) {
                setState('quota_wait', `🌙 Daily limit reached (${lastQuota.sent}/${lastQuota.limit}). Continues automatically tomorrow.`, { quota: lastQuota });
                await sleep(TICK);
                continue;
            }

            try { lane.setCapacity((await campaignPolicy.getPolicy()).sending.max_parallel); } catch (e) { /* keep the current capacity */ }
            if (!lane.tryAcquire(key)) {
                const pos = lane.position(key);
                setState('queued', `⏳ Waiting in the sending queue${pos ? ` (#${pos})` : ''}: another campaign is sending.`, { position: pos });
                await sleep(TICK);
                continue;
            }

            setState('active', null);
            return true;
        }
    };

    return {
        clear,
        /** Changes the sending hours live (campaign edited while running). */
        setWindows: (w, r) => { windows = w; if (r !== undefined) respect = !!r; },
        get state() { return state; },
        close: () => lane.release(key),
    };
};

// ── adaptive speed ──────────────────────────────────────────────────────────────────────────────
/**
 * pacer.record(outcome) after each send ('sent' | 'failed' | 'unconfirmed' | 'skipped'); multiply the
 * delay by pacer.factor. Returns { factor, message } when the speed changes, else null.
 * Slows down ×1.5 (max ×3) when ≥ 15% of the last sends went wrong; back up after 25 clean sends.
 */
const createPacer = ({ enabled = true } = {}) => {
    let factor = 1;
    let recent = [];
    let cleanStreak = 0;
    return {
        get factor() { return factor; },
        record(outcome) {
            if (!enabled || outcome === 'skipped') return null;
            const bad = outcome !== 'sent';
            recent.push(bad);
            if (recent.length > 20) recent.shift();
            cleanStreak = bad ? 0 : cleanStreak + 1;
            const badShare = recent.filter(Boolean).length / recent.length;
            if (bad && recent.length >= 5 && badShare >= 0.15 && factor < 3) {
                factor = Math.min(3, Math.round(factor * 1.5 * 100) / 100);
                recent = [];
                return { factor, message: `🐢 Failures are rising: slowing down (delays ×${factor}).` };
            }
            if (factor > 1 && cleanStreak >= 25) {
                factor = Math.max(1, Math.round((factor / 1.5) * 100) / 100);
                cleanStreak = 0;
                return { factor, message: factor === 1 ? '🚀 Sends look healthy again: back to normal speed.' : `Sends look healthier: delays ×${factor}.` };
            }
            return null;
        },
    };
};

// ── live campaign rules ─────────────────────────────────────────────────────────────────────────
/** Who the campaign rules leave out, re-checked every `refreshMinutes`. live.get(phone) → reason | null */
const createLiveRules = ({ db, campaignId, phones, policy, refreshMinutes = 10 }) => {
    let map = new Map();
    let loadedAt = 0;
    const every = isTestEnv() ? Infinity : Math.max(1, refreshMinutes) * 60000;
    const load = async () => {
        map = await audienceExclusions(db, { campaignId, phones, policy });
        loadedAt = Date.now();
    };
    return {
        init: load,
        async get(phone) {
            if (Date.now() - loadedAt > every) await load();
            return map.get(phone) || null;
        },
    };
};

// ── retry after the main run ────────────────────────────────────────────────────────────────────
const digits = (p) => String(p || '').replace(/\D/g, '');

/** The campaign's FAILED recipients (from campaign_recipients), as the original targets. */
const retryCandidates = async (db, campaignId, targets) => {
    if (!db || typeof db.campaignFailedPhones !== 'function' || !campaignId || !Array.isArray(targets)) return [];
    let failed;
    try { failed = new Set((await db.campaignFailedPhones(campaignId)).map(digits)); } catch (e) { return []; }
    if (!failed.size) return [];
    const seen = new Set();
    return targets.filter((t) => {
        const d = digits(phoneFormatter.formatNumber(t && (t.phone || t.number)));
        if (!d || !failed.has(d) || seen.has(d)) return false;
        seen.add(d);
        return true;
    });
};

/**
 * One retry round: waits `afterMinutes` (cancel ends it), then sends each candidate through the gate.
 * opts: { gate, candidates, afterMinutes, db, isCancelled, sendOne(target) → result, onOutcome(target, result),
 *         delayMs() → ms between retries, emit(message), sleep }
 * Returns { tried, recovered }.
 */
const runRetryPass = async (opts) => {
    const { gate, candidates = [], db, isCancelled = () => false, sendOne, onOutcome = () => { }, delayMs = () => 15000, emit = () => { } } = opts;
    const sleep = opts.sleep || realSleep;
    const out = { tried: 0, recovered: 0 };
    if (!candidates.length || typeof sendOne !== 'function') return out;
    const waitMs = isTestEnv() ? 5 : Math.max(1, opts.afterMinutes || 10) * 60000;
    emit(`🔁 ${candidates.length} failed send${candidates.length === 1 ? '' : 's'} will be retried in ${Math.round(waitMs / 60000)} min.`);
    const until = Date.now() + waitMs;
    while (Date.now() < until) {
        if (isCancelled()) return out;
        await sleep(Math.min(isTestEnv() ? 5 : 1000, Math.max(1, until - Date.now())));
    }
    for (let i = 0; i < candidates.length; i++) {
        if (!(await gate.clear())) break;
        const t = candidates[i];
        const phone = phoneFormatter.formatNumber(t.phone || t.number);
        if (await checkBlocklist(db, phone)) continue; // said STOP / not on WhatsApp since the first try
        const result = await sendOne(t);
        out.tried++;
        if (result && result.success) out.recovered++;
        onOutcome(t, result || { success: false });
        if (i < candidates.length - 1) {
            const until2 = Date.now() + delayMs();
            while (Date.now() < until2) {
                if (isCancelled()) return out;
                await sleep(Math.min(isTestEnv() ? 5 : 500, Math.max(1, until2 - Date.now())));
            }
        }
    }
    emit(`🔁 Retry finished: ${out.recovered} of ${out.tried} sent.`);
    return out;
};

/** Settings › Campaign Rules › Sending, never throws. */
const sendingRules = async () => {
    try { return (await campaignPolicy.getPolicy()).sending; } catch (e) { return campaignPolicy.DEFAULTS.sending; }
};

module.exports = {
    effectiveWindows, hoursStatus, parseWindows,
    createGate, createPacer, createLiveRules, retryCandidates, runRetryPass, sendingRules,
};
