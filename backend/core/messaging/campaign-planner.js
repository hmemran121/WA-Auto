'use strict';
/**
 * Campaign planner (2026-12-04): when will a campaign start and finish, how many go out each day, and what
 * holds it back — worked out from the same rules the engines use (delays, batch breaks, sending hours,
 * daily limit with warm-up). Pure: the route (routes/campaign-planning.js) supplies settings and counts.
 *
 * The simulation walks minute by minute in the business time zone: a minute counts when it is inside the
 * sending hours and the day's limit is not used up; messages go out at the average pace.
 */
const HHMM = /^(\d{1,2}):(\d{2})$/;
const SEND_OVERHEAD_MS = 3000; // typing, upload and confirmation on top of the delay (measured average)

/** 1440 booleans: is this minute of the day inside the sending hours? (end minute included, overnight ok) */
const openMinutes = (windows) => {
    const open = new Array(1440).fill(!windows || windows.length === 0);
    for (const w of windows || []) {
        const s = HHMM.exec(String(w.start)); const e = HHMM.exec(String(w.end));
        if (!s || !e) continue;
        const a = Math.min(1439, Number(s[1]) * 60 + Number(s[2]));
        const b = Math.min(1439, Number(e[1]) * 60 + Number(e[2]));
        if (a <= b) for (let m = a; m <= b; m++) open[m] = true;
        else { for (let m = a; m < 1440; m++) open[m] = true; for (let m = 0; m <= b; m++) open[m] = true; }
    }
    return open;
};

/** Average time per message (ms): delay + sending + batch breaks spread over the batch. */
const averageMessageMs = ({ delayMinMs, delayMaxMs, batching }) => {
    let ms = (delayMinMs + delayMaxMs) / 2 + SEND_OVERHEAD_MS;
    if (batching && batching.enabled) {
        const batch = Math.max(1, (batching.min + batching.max) / 2);
        ms += ((batching.breakMinMs + batching.breakMaxMs) / 2) / batch;
    }
    return ms;
};

/**
 * opts: { count, startAt (ms), delayMinMs, delayMaxMs, batching: { enabled, min, max, breakMinMs, breakMaxMs },
 *         windows: [{start,end}] (already the effective ones; [] = any time), offsetMinutes,
 *         limitForDay(dayIndex) → number | Infinity (0 = today), sentToday, maxDays }
 * Returns { perMessageMs, perHour, startsAt, finishAt, days, perDay: [{ date, count }], openMinutesPerDay,
 *           limitedBy: 'daily_limit' | 'sending_hours' | 'speed' | null, complete }
 */
const simulate = (opts) => {
    const count = Math.max(0, Math.floor(opts.count || 0));
    const off = opts.offsetMinutes || 0;
    const perMessageMs = averageMessageMs(opts);
    const ratePerMin = 60000 / perMessageMs;
    const open = openMinutes(opts.windows);
    const openPerDay = open.filter(Boolean).length;
    const maxMinutes = (opts.maxDays || 60) * 1440;
    const limitFor = opts.limitForDay || (() => Infinity);

    const start = Math.floor((opts.startAt || Date.now()) / 60000) * 60000;
    const localStart = new Date(start + off * 60000);
    let dayKey = localStart.toISOString().slice(0, 10);
    let dayIndex = 0;
    let sentDay = Math.max(0, opts.sentToday || 0);
    let dayLimit = limitFor(0);
    let left = count;
    let acc = 0;
    let startsAt = null;
    let finishAt = null;
    const perDay = [];
    let today = { date: dayKey, count: 0 };
    let hitLimit = false; let hitHours = false;

    for (let t = 0; t < maxMinutes && left > 0; t++) {
        const at = start + t * 60000;
        const local = new Date(at + off * 60000);
        const key = local.toISOString().slice(0, 10);
        if (key !== dayKey) {
            if (today.count) perDay.push(today);
            dayKey = key; dayIndex++; sentDay = 0; dayLimit = limitFor(dayIndex); acc = 0;
            today = { date: key, count: 0 };
        }
        const minuteOfDay = local.getUTCHours() * 60 + local.getUTCMinutes();
        if (!open[minuteOfDay]) { hitHours = true; acc = 0; continue; }
        if (sentDay >= dayLimit) { hitLimit = true; acc = 0; continue; }
        if (startsAt === null) startsAt = at;
        acc += ratePerMin;
        const n = Math.min(Math.floor(acc), left, dayLimit - sentDay);
        if (n > 0) {
            acc -= n; left -= n; sentDay += n; today.count += n;
            if (left === 0) finishAt = at + 60000;
        }
    }
    if (today.count) perDay.push(today);
    if (count === 0) startsAt = start;

    return {
        perMessageMs: Math.round(perMessageMs),
        perHour: Math.round(ratePerMin * 60),
        startsAt,
        finishAt,
        complete: left === 0,
        remaining: left,
        days: perDay.length,
        perDay,
        openMinutesPerDay: openPerDay,
        limitedBy: hitLimit ? 'daily_limit' : hitHours ? 'sending_hours' : count > 0 ? 'speed' : null,
    };
};

module.exports = { simulate, openMinutes, averageMessageMs, SEND_OVERHEAD_MS };
