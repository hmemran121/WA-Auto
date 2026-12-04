/**
 * Campaign planning (2026-12-04):
 *   GET   /api/campaign-queue                     every active campaign and what it is doing (sending / queued /
 *                                                 outside hours / daily limit / paused), queue order
 *   POST  /api/campaigns/plan                     before launch: when it starts and finishes, per day, warnings
 *   GET   /api/campaigns/best-times               reply / read rate by hour of sending (last 90 days)
 *   GET   /api/campaigns/calendar?from&to         campaigns in a period + the coming repeats of recurring ones
 *   PATCH /api/campaigns/scheduled/:id/recurrence set or change a repeat rule ({ recurrence }), or stop it (null)
 */
'use strict';

const campaignPolicy = require('../core/messaging/campaign-policy');
const recurrence = require('../core/messaging/recurrence');
const planner = require('../core/messaging/campaign-planner');
const lane = require('../core/messaging/send-lane');
const { effectiveWindows } = require('../core/messaging/send-flow');
const { isWhatsAppReady } = require('../core/messaging/send-guard');
const schedule = require('../core/repositories/campaign-schedule');

const HARD_MIN_DELAY = 5000;
const DEFAULT_DELAY = { min: 15000, max: 25000 };
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

const toMs = (v, fallback) => {
    const n = parseInt(v, 10);
    if (!Number.isFinite(n) || n <= 0) return fallback;
    return n < 1000 ? n * 1000 : n; // seconds or ms, like the engines
};
/** "Fri 5 Dec, 10:00" in the business time zone. */
const fmt = (ms, off) => {
    if (!ms) return '';
    const d = new Date(ms + off * 60000);
    const hh = String(d.getUTCHours()).padStart(2, '0'); const mm = String(d.getUTCMinutes()).padStart(2, '0');
    return `${WEEKDAYS[d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}, ${hh}:${mm}`;
};
const dayKey = (ms, off) => new Date(ms + off * 60000).toISOString().slice(0, 10);
const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;

module.exports = function register(app, { db }) {
    app.get('/api/campaign-queue', (req, res) => res.json({ success: true, ...lane.snapshot() }));

    // ── plan: start, finish, per day, warnings ─────────────────────────────────────────────────
    app.post('/api/campaigns/plan', async (req, res) => {
        try {
            const body = req.body || {};
            const settings = await db.getAllSettings();
            const policy = campaignPolicy.mergeForCampaign(await campaignPolicy.getPolicy(), body.policy);
            const off = parseInt(settings.timezone_offset, 10) || 0;

            let count = Math.max(0, parseInt(body.count, 10) || 0);
            if (!count && body.groupId) count = (await db.getContactsByGroup(body.groupId).catch(() => [])).length;

            // Same delay rules as the engines (campaign's own, else Settings; never under 5 s)
            const globalMin = toMs(settings.scheduler_delay_min_ms, DEFAULT_DELAY.min);
            const globalMax = toMs(settings.scheduler_delay_max_ms, DEFAULT_DELAY.max);
            const askedMin = toMs(body.delayMin, null);
            const delayMinMs = Math.max(HARD_MIN_DELAY, askedMin || globalMin);
            const delayMaxMs = Math.max(delayMinMs + 1000, toMs(body.delayMax, null) || globalMax);
            const bMin = Math.max(5, parseInt(settings.batch_min, 10) || 30);
            const batching = {
                enabled: settings.enable_batching !== 'false',
                min: bMin,
                max: Math.max(bMin + 5, parseInt(settings.batch_max, 10) || 50),
                breakMinMs: parseInt(settings.break_min_ms, 10) || 120000,
                breakMaxMs: parseInt(settings.break_max_ms, 10) || 300000,
            };

            const respect = body.respectExecutionWindows !== undefined ? !!body.respectExecutionWindows : true;
            const windows = effectiveWindows(settings, body.executionWindows, respect);

            const now = Date.now();
            const later = body.sendMode === 'later' && body.scheduledAt && !Number.isNaN(Date.parse(body.scheduledAt));
            const startAt = later ? Math.max(now, Date.parse(body.scheduledAt)) : now;

            const quota = await db.isDailyLimitReached().catch(() => ({ reached: false, sent: 0 }));
            const dailyLimit = settings.enable_daily_limit !== 'false' ? (parseInt(settings.daily_limit, 10) || 600) : null;
            const limitForDay = (i) => {
                const date = new Date(startAt + i * 86400000);
                const w = campaignPolicy.warmupToday(policy, date);
                const caps = [dailyLimit, w && w.limit].filter((n) => Number.isFinite(n));
                return caps.length ? Math.min(...caps) : Infinity;
            };
            const sentToday = dayKey(startAt, off) === dayKey(now, off) ? (Number(quota.sent) || 0) : 0;

            const sim = planner.simulate({ count, startAt, delayMinMs, delayMaxMs, batching, windows, offsetMinutes: off, limitForDay, sentToday, maxDays: 60 });

            // ── warnings, most important first ──
            const warnings = [];
            const add = (level, code, text) => warnings.push({ level, code, text });
            if (count > 0 && !sim.complete) {
                add('danger', 'too_long', `At these settings ${sim.remaining.toLocaleString()} of ${count.toLocaleString()} would still be waiting after 60 days. Raise the daily limit or widen the sending hours.`);
            }
            if (count > 0 && sim.startsAt && sim.startsAt - startAt > 10 * 60000) {
                const why = sentToday >= limitForDay(0) ? "today's daily limit is already used" : 'it is outside the sending hours';
                add('warning', 'delayed_start', `First message at ${fmt(sim.startsAt, off)}: ${why}.`);
            }
            if (!later && !isWhatsAppReady()) add('warning', 'offline', 'WhatsApp is not connected: sending starts when it is.');

            const active = lane.snapshot().flows;
            if (active.length) {
                const names = active.slice(0, 2).map((f) => `“${f.name || 'Campaign'}”`).join(', ');
                const cap = lane.snapshot().capacity;
                add('warning', 'queue', `${plural(active.length, 'campaign')} active now (${names}${active.length > 2 ? '…' : ''}). Only ${cap} send${cap === 1 ? 's' : ''} at a time: this one waits its turn, so it may finish later than shown.`);
            }
            if (count > 0 && sim.finishAt) {
                const around = await schedule.pendingBetween(startAt - 3600000, sim.finishAt, parseInt(body.campaignId, 10) || null).catch(() => []);
                if (around.length) {
                    add('warning', 'overlap', `${plural(around.length, 'other scheduled campaign')} in this period (${around.slice(0, 2).map((c) => `“${c.name}” ${fmt(Date.parse(c.scheduled_at), off)}`).join(', ')}). Campaigns take turns, so this one may finish later.`);
                }
            }

            const rule = recurrence.normalizeRule(body.recurrence);
            let repeats = null;
            if (rule) {
                const first = new Date(startAt);
                repeats = {
                    text: recurrence.describe(rule),
                    next: recurrence.project(rule, first, { anchor: first, index: 0, offsetMinutes: off, limit: 5 }).map((d) => ({ at: d.toISOString(), label: fmt(d.getTime(), off) })),
                };
                const gap = recurrence.minGapDays(rule);
                if (policy.frequency.enabled && gap) {
                    const clash = policy.frequency.rules.find((r) => Math.ceil(r.days / gap) > r.max);
                    if (clash) {
                        add('warning', 'cap_vs_repeat', `It repeats every ${plural(gap, 'day')}, but the frequency cap allows ${clash.max} campaign${clash.max === 1 ? '' : 's'} per ${plural(clash.days, 'day')}: most people will be skipped on the repeats. Turn the frequency cap off for this campaign under “Rules”, or repeat less often.`);
                    }
                }
                if (sim.finishAt && repeats.next[0] && sim.finishAt > Date.parse(repeats.next[0].at)) {
                    add('warning', 'repeat_overlap', 'One run takes longer than the time between repeats: the next run starts while this one is still sending.');
                }
            }

            if (count > 0 && sim.days > 1) {
                const reason = sim.limitedBy === 'daily_limit' ? `the daily limit allows ${Number.isFinite(limitForDay(1)) ? limitForDay(1).toLocaleString() : '—'} a day` : 'of the sending hours';
                add('info', 'multi_day', `Runs over ${plural(sim.days, 'day')} because ${reason}. It continues by itself each day.`);
            }
            if (!windows.length) add('info', 'any_time', respect ? 'No sending hours are set: it sends at any time, also at night.' : 'Sending hours are off for this campaign: it sends at any time, also at night.');
            if (askedMin && askedMin < HARD_MIN_DELAY) add('info', 'min_delay', 'Waits under 5 seconds are raised to 5 seconds (the anti-ban minimum).');
            const warm = campaignPolicy.warmupToday(policy, new Date(startAt));
            if (warm) add('info', 'warmup', `Warm-up is on: day ${warm.day}, ${warm.limit.toLocaleString()} messages that day.`);

            res.json({
                success: true,
                count,
                timezoneOffset: off,
                estimate: {
                    ...sim,
                    startsAtLabel: fmt(sim.startsAt, off),
                    finishAtLabel: fmt(sim.finishAt, off),
                    durationMs: sim.startsAt && sim.finishAt ? sim.finishAt - sim.startsAt : null,
                },
                applied: {
                    delayMinMs, delayMaxMs, batching, windows, respect,
                    dailyLimit: Number.isFinite(limitForDay(0)) ? limitForDay(0) : null,
                    sentToday,
                    adaptiveSpeed: policy.sending.adaptive_speed,
                    retryFailed: policy.sending.retry_failed,
                    retryAfterMinutes: policy.sending.retry_after_minutes,
                    maxParallel: policy.sending.max_parallel,
                },
                repeats,
                warnings,
            });
        } catch (e) {
            console.error('[CampaignPlan]', e.message);
            res.status(500).json({ success: false, error: 'Could not work out the plan' });
        }
    });

    // ── best hours ──────────────────────────────────────────────────────────────────────────────
    app.get('/api/campaigns/best-times', async (req, res) => {
        try {
            const settings = await db.getAllSettings();
            const off = parseInt(settings.timezone_offset, 10) || 0;
            const rows = await schedule.hourStats(off, req.query.days || 90);
            const sends = rows.reduce((s, r) => s + r.sends, 0);
            const replies = rows.reduce((s, r) => s + r.replies, 0);
            const overall = sends ? replies / sends : 0;
            const open = planner.openMinutes(effectiveWindows(settings, null, true));
            const minSends = Math.max(10, Math.round(sends * 0.02));
            const hours = rows.map((r) => ({
                hour: r.hour, sends: r.sends, reads: r.reads, replies: r.replies,
                replyRate: r.sends ? r.replies / r.sends : 0,
                readRate: r.sends ? r.reads / r.sends : 0,
                insideHours: open[r.hour * 60] || open[r.hour * 60 + 59],
            }));
            const best = hours
                .filter((h) => h.sends >= minSends && h.replies > 0)
                .sort((a, b) => b.replyRate - a.replyRate || b.sends - a.sends)
                .slice(0, 3)
                .map((h) => ({ ...h, lift: overall ? h.replyRate / overall : null }));
            res.json({ success: true, timezoneOffset: off, enough: sends >= 30 && best.length > 0, sample: sends, overallReplyRate: overall, hours, best });
        } catch (e) {
            console.error('[BestTimes]', e.message);
            res.status(500).json({ success: false, error: 'Could not read the reply times' });
        }
    });

    // ── calendar ────────────────────────────────────────────────────────────────────────────────
    app.get('/api/campaigns/calendar', async (req, res) => {
        try {
            const now = new Date();
            const from = req.query.from && !Number.isNaN(Date.parse(req.query.from)) ? new Date(req.query.from) : new Date(now.getFullYear(), now.getMonth(), 1);
            const to = req.query.to && !Number.isNaN(Date.parse(req.query.to)) ? new Date(req.query.to) : new Date(from.getTime() + 42 * 86400000);
            if (to - from > 100 * 86400000) return res.status(400).json({ success: false, error: 'At most 100 days at a time' });
            const settings = await db.getAllSettings();
            const off = parseInt(settings.timezone_offset, 10) || 0;
            const items = await schedule.calendar(from, to);
            const projected = [];
            for (const s of await schedule.repeatingSeries()) {
                if (!s.scheduled_at) continue;
                const rule = recurrence.normalizeRule(s.recurrence);
                if (!rule) continue;
                const anchor = rule.anchor ? new Date(rule.anchor) : new Date(s.anchor_at || s.scheduled_at);
                for (const d of recurrence.project(rule, new Date(s.scheduled_at), { anchor, index: s.series_index, offsetMinutes: off, to, limit: 60 })) {
                    if (d >= from) projected.push({ seriesId: s.series_id, name: s.name, at: d.toISOString(), targetName: s.target_name, total: s.total_recipients, rule: recurrence.describe(rule) });
                }
            }
            res.json({ success: true, from: from.toISOString(), to: to.toISOString(), timezoneOffset: off, items: items.map((i) => ({ ...i, repeat: recurrence.describe(i.recurrence) })), projected });
        } catch (e) {
            console.error('[CampaignCalendar]', e.message);
            res.status(500).json({ success: false, error: 'Could not load the calendar' });
        }
    });

    // ── repeat rule of a scheduled campaign ────────────────────────────────────────────────────
    app.patch('/api/campaigns/scheduled/:id/recurrence', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const campaign = await db.getScheduledCampaignById(id);
            if (!campaign) return res.status(404).json({ success: false, error: 'Campaign not found' });
            const input = req.body ? req.body.recurrence : null;
            if (input === null || input === undefined) {
                const out = await schedule.stopSeries(campaign.series_id || campaign.id, { cancelPending: req.body?.cancelPending !== false });
                return res.json({ success: true, stopped: true, ...out });
            }
            if (campaign.type !== 'scheduled' || campaign.status !== 'pending') {
                return res.status(409).json({ success: false, error: 'Only a scheduled campaign that has not started can get a repeat rule' });
            }
            const rule = recurrence.normalizeRule({ ...input, anchor: campaign.scheduled_at });
            if (!rule) return res.status(400).json({ success: false, error: 'Invalid repeat rule' });
            await schedule.setRecurrence(id, rule);
            res.json({ success: true, recurrence: rule, text: recurrence.describe(rule) });
        } catch (e) {
            if (schedule.isMissingRecurrence(e)) return res.status(409).json({ success: false, error: 'Recurring campaigns need the database update (migration 1766188800000) first.' });
            console.error('[CampaignRecurrence]', e.message);
            res.status(500).json({ success: false, error: 'Could not save the repeat rule' });
        }
    });
};
