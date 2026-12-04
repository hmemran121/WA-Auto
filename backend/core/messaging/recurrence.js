'use strict';
/**
 * Recurring campaigns (2026-12-04): the repeat rule of a scheduled campaign and its next dates.
 *
 *   rule = { freq: 'daily' | 'weekly' | 'monthly', interval: 1–30, weekdays: [0–6] (weekly, 0 = Sunday),
 *            until: 'YYYY-MM-DD' | null, count: 2–365 | null }
 *
 * Dates are worked out in the business time zone (Settings › timezone offset, minutes from UTC) so
 * "every Friday at 10:00" stays 10:00 local. Every occurrence keeps the first one's time of day.
 */
const FREQS = ['daily', 'weekly', 'monthly'];
const DAY_MS = 86400000;
const WEEKDAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

const int = (v, min, max, dflt) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : dflt;
};

/** A valid rule from any input, or null (no repeat). */
const normalizeRule = (input) => {
    let r = input;
    if (typeof r === 'string') { try { r = JSON.parse(r); } catch (e) { return null; } }
    if (!r || typeof r !== 'object' || !FREQS.includes(r.freq)) return null;
    const weekdays = Array.isArray(r.weekdays)
        ? [...new Set(r.weekdays.map(Number).filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))].sort()
        : [];
    const until = typeof r.until === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.until) && !Number.isNaN(Date.parse(r.until)) ? r.until : null;
    const count = r.count === null || r.count === undefined || r.count === '' ? null : int(r.count, 2, 365, null);
    // anchor: the first occurrence (keeps "every 2 weeks" and "the 31st of each month" on track)
    const anchor = typeof r.anchor === 'string' && !Number.isNaN(Date.parse(r.anchor)) ? new Date(r.anchor).toISOString() : null;
    return { freq: r.freq, interval: int(r.interval, 1, 30, 1), weekdays: r.freq === 'weekly' ? weekdays : [], until, count, anchor };
};

// local ↔ UTC: a "local" Date holds local wall time in its UTC fields
const toLocal = (d, off) => new Date(new Date(d).getTime() + off * 60000);
const fromLocal = (d, off) => new Date(d.getTime() - off * 60000);
const localDay = (d) => d.toISOString().slice(0, 10);
const weekStart = (d) => Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - d.getUTCDay() * DAY_MS;
const daysInMonth = (y, m) => new Date(Date.UTC(y, m + 1, 0)).getUTCDate();

/**
 * The occurrence after `prev` (Date), or null when the series is over.
 * opts: { anchor: first occurrence (Date), index: 0-based index of prev, offsetMinutes }
 */
const nextOccurrence = (ruleInput, prev, { anchor = prev, index = 0, offsetMinutes = 0 } = {}) => {
    const rule = normalizeRule(ruleInput);
    if (!rule || !prev) return null;
    if (rule.count && index + 1 >= rule.count) return null;
    const p = toLocal(prev, offsetMinutes);
    const a = toLocal(anchor, offsetMinutes);
    let next = null;

    if (rule.freq === 'daily') {
        next = new Date(p.getTime() + rule.interval * DAY_MS);
    } else if (rule.freq === 'weekly') {
        const days = rule.weekdays.length ? rule.weekdays : [a.getUTCDay()];
        const aWeek = weekStart(a);
        for (let d = 1; d <= 7 * rule.interval + 7; d++) {
            const c = new Date(p.getTime() + d * DAY_MS);
            const weeks = Math.round((weekStart(c) - aWeek) / (7 * DAY_MS));
            if (days.includes(c.getUTCDay()) && weeks % rule.interval === 0) { next = c; break; }
        }
    } else {
        const monthIndex = p.getUTCMonth() + rule.interval;
        const y = p.getUTCFullYear() + Math.floor(monthIndex / 12);
        const m = monthIndex % 12;
        const day = Math.min(a.getUTCDate(), daysInMonth(y, m));
        next = new Date(Date.UTC(y, m, day, p.getUTCHours(), p.getUTCMinutes(), 0));
    }
    if (!next) return null;
    if (rule.until && localDay(next) > rule.until) return null;
    return fromLocal(next, offsetMinutes);
};

/** The next `limit` dates after `prev` that fall before `to` (for the calendar). */
const project = (rule, prev, { anchor = prev, index = 0, offsetMinutes = 0, to, limit = 60 } = {}) => {
    const out = [];
    let cur = new Date(prev);
    let i = index;
    const end = to ? new Date(to).getTime() : Infinity;
    while (out.length < limit) {
        const n = nextOccurrence(rule, cur, { anchor, index: i, offsetMinutes });
        if (!n || n.getTime() > end) break;
        out.push(n);
        cur = n; i++;
    }
    return out;
};

/** "Every week on Mon, Thu · 5 times" */
const describe = (ruleInput) => {
    const r = normalizeRule(ruleInput);
    if (!r) return null;
    const unit = { daily: 'day', weekly: 'week', monthly: 'month' }[r.freq];
    let s = r.interval === 1 ? `Every ${unit}` : `Every ${r.interval} ${unit}s`;
    if (r.freq === 'weekly' && r.weekdays.length) s += ` on ${r.weekdays.map((d) => WEEKDAY_NAMES[d]).join(', ')}`;
    if (r.count) s += ` · ${r.count} times`;
    if (r.until) s += ` · until ${r.until}`;
    return s;
};

/** Shortest gap between two occurrences, in days (for the frequency-cap warning). */
const minGapDays = (ruleInput) => {
    const r = normalizeRule(ruleInput);
    if (!r) return null;
    if (r.freq === 'daily') return r.interval;
    if (r.freq === 'monthly') return 28 * r.interval;
    const days = r.weekdays.length ? r.weekdays : [0];
    if (days.length === 1) return 7 * r.interval;
    let gap = 7;
    for (let i = 0; i < days.length; i++) gap = Math.min(gap, (days[(i + 1) % days.length] - days[i] + 7) % 7 || 7);
    return gap;
};

module.exports = { FREQS, normalizeRule, nextOccurrence, project, describe, minGapDays };
