'use strict';
/**
 * Campaign policy (2026-12-03): every campaign rule in one place, editable in Settings › Campaign Rules,
 * stored as JSON in app_settings.campaign_policy. Code keeps only safe defaults; a campaign may override
 * parts of it (campaigns.policy), e.g. a one-off announcement that ignores the frequency cap.
 *
 *   tracking   how long a reply counts for a campaign, tag limit, when "not on WhatsApp" is checked again
 *   tags       the tag words the AI prefers (on top of Settings › AI Tagging Instructions)
 *   frequency  how often one person may get campaigns, who is left out, who is exempt
 *   warmup     daily limit that grows day by day for a new number (never above Settings › daily limit)
 *   safety     pause a campaign when failures / "not on WhatsApp" / STOP replies pass a share of the sends
 *   followup   how often the follow-up runner looks for due follow-ups
 *   sending    the sending queue (campaigns at once), retry of failed sends, adaptive speed, how often the
 *              rules are re-checked during a long campaign (core/messaging/send-flow.js)
 *
 * STOP (opt-out) is not a policy: it is always honoured and nothing here can turn it off.
 * Every change is written to audit_logs (who, when, before → after).
 */
const settingsRepo = require('../repositories/settings');
const { one, many } = require('../repositories/base');

const KEY = 'campaign_policy';
const CACHE_MS = 10000;

const WARMUP_PRESETS = {
    slow: { start_limit: 50, daily_increase: 25, max_limit: 500 },
    medium: { start_limit: 100, daily_increase: 50, max_limit: 1000 },
    fast: { start_limit: 200, daily_increase: 100, max_limit: 1500 },
};

const DEFAULTS = Object.freeze({
    tracking: { reply_window_days: 7, not_on_whatsapp_recheck_days: 60, max_tags_per_customer: 20 },
    tags: {
        hint_enabled: true,
        vocabulary: ['interested', 'price_asked', 'product_inquiry', 'bargaining', 'ordered', 'delivery_question', 'complaint', 'not_interested', 'repeat_buyer'],
    },
    frequency: {
        enabled: true,
        rules: [{ days: 7, max: 1 }],
        skip_recent_order_days: 0,
        skip_active_chat_hours: 0,
        exempt_group_ids: [],
        exempt_tags: [],
    },
    warmup: { enabled: false, preset: 'medium', ...WARMUP_PRESETS.medium, started_on: null },
    safety: {
        enabled: true,
        check_every: 10,
        min_sample: 30,
        max_fail_rate: 20,
        max_not_on_whatsapp_rate: 30,
        max_opt_out_rate: 5,
        action: 'pause',
        lower_limit_percent: 50,
    },
    followup: { check_interval_minutes: 15 },
    sending: {
        max_parallel: 1,
        retry_failed: true,
        retry_after_minutes: 10,
        adaptive_speed: true,
        recheck_rules_minutes: 10,
    },
});

// ── validation ──────────────────────────────────────────────────────────────────────────────
const int = (v, min, max, dflt) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return dflt;
    return Math.min(max, Math.max(min, Math.round(n)));
};
const bool = (v, dflt) => (typeof v === 'boolean' ? v : v === 'true' ? true : v === 'false' ? false : dflt);
const pick = (v, allowed, dflt) => (allowed.includes(v) ? v : dflt);
const tagWord = (t) => String(t || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 30);
const tagList = (v, dflt, max = 50) => (Array.isArray(v) ? [...new Set(v.map(tagWord).filter(Boolean))].slice(0, max) : dflt);
const idList = (v) => (Array.isArray(v) ? [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))].slice(0, 200) : []);
const isoDate = (v) => (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v)) ? v : null);

/** A complete, valid policy from any input (unknown keys dropped, numbers clamped). */
const normalize = (input = {}) => {
    const p = input && typeof input === 'object' ? input : {};
    const t = p.tracking || {}; const g = p.tags || {}; const f = p.frequency || {}; const w = p.warmup || {};
    const s = p.safety || {}; const fu = p.followup || {}; const sd = p.sending || {};
    const D = DEFAULTS;
    const rules = Array.isArray(f.rules)
        ? f.rules.map((r) => ({ days: int(r && r.days, 1, 365, 7), max: int(r && r.max, 1, 100, 1) })).slice(0, 5)
        : D.frequency.rules.map((r) => ({ ...r }));
    const preset = pick(w.preset, ['slow', 'medium', 'fast', 'custom'], D.warmup.preset);
    const base = preset === 'custom' ? {} : WARMUP_PRESETS[preset];
    return {
        tracking: {
            reply_window_days: int(t.reply_window_days, 1, 60, D.tracking.reply_window_days),
            not_on_whatsapp_recheck_days: int(t.not_on_whatsapp_recheck_days, 1, 365, D.tracking.not_on_whatsapp_recheck_days),
            max_tags_per_customer: int(t.max_tags_per_customer, 5, 100, D.tracking.max_tags_per_customer),
        },
        tags: {
            hint_enabled: bool(g.hint_enabled, D.tags.hint_enabled),
            vocabulary: tagList(g.vocabulary, [...D.tags.vocabulary]),
        },
        frequency: {
            enabled: bool(f.enabled, D.frequency.enabled),
            rules,
            skip_recent_order_days: int(f.skip_recent_order_days, 0, 365, 0),
            skip_active_chat_hours: int(f.skip_active_chat_hours, 0, 720, 0),
            exempt_group_ids: idList(f.exempt_group_ids),
            exempt_tags: tagList(f.exempt_tags, []),
        },
        warmup: {
            enabled: bool(w.enabled, D.warmup.enabled),
            preset,
            start_limit: int(base.start_limit ?? w.start_limit, 10, 5000, D.warmup.start_limit),
            daily_increase: int(base.daily_increase ?? w.daily_increase, 0, 2000, D.warmup.daily_increase),
            max_limit: int(base.max_limit ?? w.max_limit, 10, 20000, D.warmup.max_limit),
            started_on: isoDate(w.started_on),
        },
        safety: {
            enabled: bool(s.enabled, D.safety.enabled),
            check_every: int(s.check_every, 1, 500, D.safety.check_every),
            min_sample: int(s.min_sample, 5, 5000, D.safety.min_sample),
            max_fail_rate: int(s.max_fail_rate, 1, 100, D.safety.max_fail_rate),
            max_not_on_whatsapp_rate: int(s.max_not_on_whatsapp_rate, 1, 100, D.safety.max_not_on_whatsapp_rate),
            max_opt_out_rate: int(s.max_opt_out_rate, 1, 100, D.safety.max_opt_out_rate),
            action: pick(s.action, ['pause', 'pause_and_lower_limit'], D.safety.action),
            lower_limit_percent: int(s.lower_limit_percent, 10, 90, D.safety.lower_limit_percent),
        },
        followup: { check_interval_minutes: int(fu.check_interval_minutes, 5, 1440, D.followup.check_interval_minutes) },
        sending: {
            max_parallel: int(sd.max_parallel, 1, 3, D.sending.max_parallel),
            retry_failed: bool(sd.retry_failed, D.sending.retry_failed),
            retry_after_minutes: int(sd.retry_after_minutes, 1, 240, D.sending.retry_after_minutes),
            adaptive_speed: bool(sd.adaptive_speed, D.sending.adaptive_speed),
            recheck_rules_minutes: int(sd.recheck_rules_minutes, 1, 120, D.sending.recheck_rules_minutes),
        },
    };
};

// ── per-campaign override: only these parts may differ for one campaign ──────────────────────────
/** A campaign's own rules (campaigns.policy) on top of the global policy. */
const OVERRIDABLE = ['frequency', 'safety'];
const sanitizeOverride = (o) => {
    if (!o || typeof o !== 'object') return null;
    const out = {};
    for (const k of OVERRIDABLE) if (o[k] && typeof o[k] === 'object') out[k] = o[k];
    return Object.keys(out).length ? out : null;
};
const mergeForCampaign = (policy, override) => {
    const o = sanitizeOverride(typeof override === 'string' ? safeJson(override) : override);
    if (!o) return policy;
    const merged = { ...policy };
    for (const k of Object.keys(o)) merged[k] = { ...policy[k], ...o[k] };
    return normalize(merged);
};
const safeJson = (s) => { try { return JSON.parse(s); } catch (e) { return null; } };

// ── storage ─────────────────────────────────────────────────────────────────────────────────────
let cache = null;
let cachedAt = 0;

/** The current policy (cached for 10 s; a save clears the cache). Never throws: defaults on errors. */
const getPolicy = async () => {
    if (cache && Date.now() - cachedAt < CACHE_MS) return cache;
    let stored = null;
    try { stored = safeJson(await settingsRepo.getSetting(KEY)); } catch (e) { /* table missing: defaults */ }
    cache = normalize(stored || {});
    cachedAt = Date.now();
    return cache;
};
const invalidate = () => { cache = null; cachedAt = 0; };

// Local date, to match warmupToday's local-day counting (a UTC date would be a day behind local
// 00:00–05:59 in tz +6, and warm-up would silently start on "day 2")
const today = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

/** Saves a policy (validated). Turning warm-up on starts it today unless a start day is given. */
const savePolicy = async (input, { userId = null, tenantId = null, ip = null } = {}) => {
    const before = await getPolicy();
    const next = normalize(input);
    if (next.warmup.enabled && !next.warmup.started_on) next.warmup.started_on = before.warmup.started_on || today();
    if (!next.warmup.enabled) next.warmup.started_on = null;
    await settingsRepo.setSetting(KEY, JSON.stringify(next));
    invalidate();
    const changed = Object.keys(next).filter((k) => JSON.stringify(next[k]) !== JSON.stringify(before[k]));
    if (changed.length) {
        await one(
            `INSERT INTO audit_logs (user_id, tenant_id, action, resource, resource_id, details, ip_address)
             VALUES ($1, $2, 'campaign_policy.update', 'campaign_policy', NULL, $3, $4) RETURNING id`,
            [userId, tenantId, JSON.stringify({ changed, before: pickKeys(before, changed), after: pickKeys(next, changed) }), ip ? String(ip).slice(0, 45) : null],
        ).catch((e) => console.warn('[CampaignPolicy] audit log:', e.message));
    }
    return next;
};
const pickKeys = (o, keys) => Object.fromEntries(keys.map((k) => [k, o[k]]));

/** Latest policy changes (who, when, what). */
const history = async (limit = 20) => many(
    `SELECT a.id, a.created_at, a.details, u.name AS user_name, u.email AS user_email
       FROM audit_logs a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.resource = 'campaign_policy' ORDER BY a.id DESC LIMIT $1`,
    [Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100)],
);

/**
 * Today's warm-up limit ({ day, limit }), or null when warm-up is off. Day 1 = the start day.
 * The real daily limit is the lower of this and Settings › daily limit.
 */
const warmupToday = (policy, now = new Date()) => {
    const w = policy && policy.warmup;
    if (!w || !w.enabled || !w.started_on) return null;
    const start = Date.parse(`${w.started_on}T00:00:00`);
    const startOfToday = new Date(now); startOfToday.setHours(0, 0, 0, 0);
    const day = Math.max(1, Math.floor((startOfToday.getTime() - start) / 86400000) + 1);
    return { day, limit: Math.min(w.max_limit, w.start_limit + (day - 1) * w.daily_increase) };
};

module.exports = {
    KEY, DEFAULTS, WARMUP_PRESETS, OVERRIDABLE,
    normalize, sanitizeOverride, mergeForCampaign, getPolicy, savePolicy, invalidate, history, warmupToday,
};
