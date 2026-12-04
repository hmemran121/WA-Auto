'use strict';
/**
 * Send flow (2026-12-04): the gate every campaign passes before each message, the sending queue, adaptive
 * speed, recurring rules and the launch planner. Pure units: db and the clock-dependent window check are mocked.
 */
process.env.NODE_ENV = 'test';

jest.mock('../../utils/windowHelper', () => ({ getWindowStatus: jest.fn(() => ({ isOpen: true, msUntilOpen: 0 })) }));
jest.mock('../../core/messaging/campaign-policy', () => {
    const actual = jest.requireActual('../../core/messaging/campaign-policy');
    return { ...actual, getPolicy: jest.fn(async () => actual.normalize({})) };
});

const windowHelper = require('../../utils/windowHelper');
const lane = require('../../core/messaging/send-lane');
const flow = require('../../core/messaging/send-flow');
const recurrence = require('../../core/messaging/recurrence');
const planner = require('../../core/messaging/campaign-planner');
const campaignPolicy = require('../../core/messaging/campaign-policy');

const tick = () => new Promise((r) => setTimeout(r, 15));
const settingsDb = (settings = {}, quota = { reached: false, sent: 0, limit: 100 }) => ({
    getAllSettings: jest.fn(async () => settings),
    isDailyLimitReached: jest.fn(async () => quota),
});

afterEach(() => {
    lane._reset();
    windowHelper.getWindowStatus.mockReset();
    windowHelper.getWindowStatus.mockReturnValue({ isOpen: true, msUntilOpen: 0 });
});

describe('sending hours', () => {
    const settings = { enable_windows: 'true', execution_windows: JSON.stringify([{ start: '09:00', end: '17:00' }]) };
    test("a campaign's own hours win over Settings; none = Settings; master switch off = none", () => {
        expect(flow.effectiveWindows(settings, [{ start: '20:00', end: '22:00' }], true)).toEqual([{ start: '20:00', end: '22:00' }]);
        expect(flow.effectiveWindows(settings, '[]', true)).toEqual([{ start: '09:00', end: '17:00' }]);
        expect(flow.effectiveWindows(settings, null, false)).toEqual([]);
        expect(flow.effectiveWindows({ ...settings, enable_windows: 'false' }, [{ start: '20:00', end: '22:00' }], true)).toEqual([]);
        expect(flow.effectiveWindows(settings, [{ start: 'x', end: '22:00' }], true)).toEqual([{ start: '09:00', end: '17:00' }]);
    });
    test('the window check gets the campaign hours, not Settings', () => {
        flow.hoursStatus(settings, [{ start: '20:00', end: '22:00' }], true);
        expect(windowHelper.getWindowStatus).toHaveBeenCalledWith([{ start: '20:00', end: '22:00' }], 0);
    });
});

describe('sending queue (lane)', () => {
    beforeEach(() => lane.setEnforced(true));

    test('one campaign at a time; the next waits its turn, then goes', () => {
        lane.register('a', { name: 'A' }); lane.register('b', { name: 'B' });
        expect(lane.tryAcquire('a')).toBe(true);
        expect(lane.tryAcquire('b')).toBe(false);
        expect(lane.position('b')).toBe(1);
        lane.release('a');
        expect(lane.tryAcquire('b')).toBe(true);
    });

    test('capacity 2 lets two send', () => {
        lane.setCapacity(2);
        ['a', 'b', 'c'].forEach((k) => lane.register(k));
        expect(lane.tryAcquire('a')).toBe(true);
        expect(lane.tryAcquire('b')).toBe(true);
        expect(lane.tryAcquire('c')).toBe(false);
    });

    test('a paused campaign gives its turn away and comes back first', () => {
        lane.register('a'); lane.register('b'); lane.register('c');
        expect(lane.tryAcquire('a')).toBe(true);
        lane.tryAcquire('b'); lane.tryAcquire('c'); // waiting: b, c
        lane.yieldTurn('a'); // a is paused
        expect(lane.tryAcquire('b')).toBe(true);
        lane.tryAcquire('a'); // a is ready again: ahead of c (it had started)
        lane.release('b');
        expect(lane.tryAcquire('c')).toBe(false);
        expect(lane.tryAcquire('a')).toBe(true);
    });

    test('snapshot lists holders first, then the queue in order', () => {
        lane.register('a', { name: 'A' }); lane.register('b', { name: 'B' });
        lane.tryAcquire('a'); lane.tryAcquire('b');
        const s = lane.snapshot();
        expect(s.flows.map((f) => [f.key, f.holding, f.position])).toEqual([['a', true, 0], ['b', false, 1]]);
    });
});

describe('gate', () => {
    test('waits while paused, then continues', async () => {
        let paused = true;
        const states = [];
        const gate = flow.createGate({ db: settingsDb(), key: 'g1', isPaused: () => paused, emit: (s) => states.push(s) });
        const p = gate.clear();
        await tick();
        expect(states).toEqual(['paused']);
        paused = false;
        await expect(p).resolves.toBe(true);
        expect(states).toEqual(['paused', 'active']);
    });

    test('a pause given during the sending-hours wait is kept when the hours start (old bug)', async () => {
        let paused = false;
        const states = [];
        windowHelper.getWindowStatus.mockReturnValue({ isOpen: false, msUntilOpen: 1000, nextOpeningAt: '09:00' });
        const db = settingsDb({ execution_windows: JSON.stringify([{ start: '09:00', end: '17:00' }]) });
        const gate = flow.createGate({ db, key: 'g2', isPaused: () => paused, emit: (s) => states.push(s) });
        let done = false;
        gate.clear().then(() => { done = true; });
        await tick();
        expect(states).toEqual(['window_wait']);
        paused = true; // the user pauses while it waits for the hours
        windowHelper.getWindowStatus.mockReturnValue({ isOpen: true, msUntilOpen: 0 });
        await tick(); await tick();
        expect(done).toBe(false);
        expect(states[states.length - 1]).toBe('paused');
        paused = false;
        await tick(); await tick();
        expect(done).toBe(true);
    });

    test('daily limit: waits, then goes on with a "new day" message', async () => {
        const quota = { reached: true, sent: 10, limit: 10 };
        const db = settingsDb({}, quota);
        const msgs = [];
        const gate = flow.createGate({ db, key: 'g3', emit: (s, m) => msgs.push([s, m]) });
        const p = gate.clear();
        await tick();
        expect(msgs[0][0]).toBe('quota_wait');
        expect(msgs[0][1]).toMatch(/Daily limit reached \(10\/10\)/);
        quota.reached = false;
        await expect(p).resolves.toBe(true);
        expect(msgs[1]).toEqual(['active', '▶ New day: continuing the campaign.']);
    });

    test('a cancel ends the wait with false', async () => {
        let cancelled = false;
        const gate = flow.createGate({ db: settingsDb(), key: 'g4', isPaused: () => true, isCancelled: () => cancelled });
        const p = gate.clear();
        await tick();
        cancelled = true;
        await expect(p).resolves.toBe(false);
    });

    test('second campaign is queued until the first ends', async () => {
        lane.setEnforced(true);
        const a = flow.createGate({ db: settingsDb(), key: 'qa' });
        const states = [];
        const b = flow.createGate({ db: settingsDb(), key: 'qb', emit: (s) => states.push(s) });
        await expect(a.clear()).resolves.toBe(true);
        let bGo = false;
        b.clear().then(() => { bGo = true; });
        await tick();
        expect(states).toEqual(['queued']);
        expect(bGo).toBe(false);
        a.close();
        await tick(); await tick();
        expect(bGo).toBe(true);
    });

    test('WhatsApp down: asks the engine to pause', async () => {
        const guard = require('../../core/messaging/send-guard');
        guard.setWhatsAppStateProvider(() => 'disconnected');
        let paused = false;
        const reasons = [];
        const gate = flow.createGate({ db: settingsDb(), key: 'g5', isPaused: () => paused, pauseForWhatsApp: (r) => { reasons.push(r); paused = true; }, isCancelled: () => reasons.length > 0 && paused });
        await expect(gate.clear()).resolves.toBe(false);
        expect(reasons[0]).toMatch(/not connected/);
        guard.setWhatsAppStateProvider(null);
    });
});

describe('adaptive speed', () => {
    test('slows down when failures rise and speeds up after clean sends', () => {
        const pacer = flow.createPacer({ enabled: true });
        ['sent', 'sent', 'sent', 'sent'].forEach((o) => pacer.record(o));
        const slow = pacer.record('failed');
        expect(slow && slow.factor).toBe(1.5);
        expect(pacer.factor).toBe(1.5);
        let back = null;
        for (let i = 0; i < 25; i++) back = pacer.record('sent') || back;
        expect(back.factor).toBe(1);
        expect(back.message).toMatch(/normal speed/);
    });
    test('skips do not count; off = always ×1', () => {
        const off = flow.createPacer({ enabled: false });
        for (let i = 0; i < 10; i++) off.record('failed');
        expect(off.factor).toBe(1);
        const p = flow.createPacer({ enabled: true });
        for (let i = 0; i < 10; i++) p.record('skipped');
        expect(p.factor).toBe(1);
    });
    test('never slower than ×3', () => {
        const p = flow.createPacer({ enabled: true });
        for (let i = 0; i < 200; i++) p.record('failed');
        expect(p.factor).toBe(3);
    });
});

describe('retry after the run', () => {
    test('only FAILED recipients of this campaign, as their original targets', async () => {
        const db = { campaignFailedPhones: jest.fn(async () => ['8801711111111']) };
        const targets = [{ name: 'A', phone: '01711111111' }, { name: 'B', phone: '01722222222' }];
        const c = await flow.retryCandidates(db, 5, targets);
        expect(c).toEqual([{ name: 'A', phone: '01711111111' }]);
        expect(db.campaignFailedPhones).toHaveBeenCalledWith(5);
    });

    test('sends through the gate, skips numbers blocked since, reports the result', async () => {
        const gate = flow.createGate({ db: settingsDb(), key: 'r1' });
        const db = { isNumberBlocked: jest.fn(async (p) => (String(p).endsWith('1722222222') ? { reason: 'opt_out' } : null)) };
        const sendOne = jest.fn(async () => ({ success: true }));
        const outcomes = [];
        const out = await flow.runRetryPass({
            gate, db, candidates: [{ phone: '01711111111' }, { phone: '01722222222' }], sendOne,
            onOutcome: (t, r) => outcomes.push([t.phone, r.success]), delayMs: () => 1,
        });
        expect(out).toEqual({ tried: 1, recovered: 1 });
        expect(outcomes).toEqual([['01711111111', true]]); // the opted-out number is not retried
    });

    test('a cancel during the wait stops the retry', async () => {
        const gate = flow.createGate({ db: settingsDb(), key: 'r2' });
        const sendOne = jest.fn();
        const out = await flow.runRetryPass({ gate, db: {}, candidates: [{ phone: '1' }], sendOne, isCancelled: () => true });
        expect(out.tried).toBe(0);
        expect(sendOne).not.toHaveBeenCalled();
    });
});

describe('recurring campaigns', () => {
    const at = (s) => new Date(s);
    test('daily, every 2 days', () => {
        const n = recurrence.nextOccurrence({ freq: 'daily', interval: 2 }, at('2026-12-05T04:00:00Z'));
        expect(n.toISOString()).toBe('2026-12-07T04:00:00.000Z');
    });
    test('weekly on Mon and Thu keeps the local time (UTC+6)', () => {
        const off = 360;
        // Sat 5 Dec 2026 10:00 local = 04:00Z → Mon 7 Dec 10:00 local, Thu 10 Dec, Mon 14 Dec
        const first = at('2026-12-05T04:00:00Z');
        const dates = recurrence.project({ freq: 'weekly', interval: 1, weekdays: [1, 4] }, first, { anchor: first, offsetMinutes: off, limit: 3 });
        expect(dates.map((d) => d.toISOString())).toEqual(['2026-12-07T04:00:00.000Z', '2026-12-10T04:00:00.000Z', '2026-12-14T04:00:00.000Z']);
    });
    test('every 2 weeks skips the week in between', () => {
        const first = at('2026-12-07T04:00:00Z'); // Monday
        const dates = recurrence.project({ freq: 'weekly', interval: 2, weekdays: [1] }, first, { anchor: first, limit: 2 });
        expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual(['2026-12-21', '2027-01-04']);
    });
    test('monthly on the 31st falls back to the last day of shorter months', () => {
        const first = at('2027-01-31T04:00:00Z');
        const dates = recurrence.project({ freq: 'monthly', interval: 1 }, first, { anchor: first, limit: 3 });
        expect(dates.map((d) => d.toISOString().slice(0, 10))).toEqual(['2027-02-28', '2027-03-31', '2027-04-30']);
    });
    test('count and until end the series', () => {
        const first = at('2026-12-05T04:00:00Z');
        expect(recurrence.project({ freq: 'daily', count: 3 }, first, { limit: 10 })).toHaveLength(2);
        expect(recurrence.project({ freq: 'daily', until: '2026-12-07' }, first, { limit: 10 })).toHaveLength(2);
    });
    test('invalid input = no repeat; describe and the shortest gap', () => {
        expect(recurrence.normalizeRule({ freq: 'hourly' })).toBeNull();
        expect(recurrence.normalizeRule(null)).toBeNull();
        expect(recurrence.describe({ freq: 'weekly', interval: 1, weekdays: [5] })).toBe('Every week on Fri');
        expect(recurrence.minGapDays({ freq: 'weekly', weekdays: [1, 4] })).toBe(3);
        expect(recurrence.minGapDays({ freq: 'daily', interval: 2 })).toBe(2);
    });
});

describe('launch planner', () => {
    const base = { delayMinMs: 15000, delayMaxMs: 25000, batching: { enabled: false }, offsetMinutes: 0 };
    test('a daily limit spreads the campaign over days', () => {
        const r = planner.simulate({ ...base, count: 1000, startAt: Date.parse('2026-12-05T00:00:00Z'), windows: [], limitForDay: () => 400, sentToday: 0 });
        expect(r.complete).toBe(true);
        expect(r.perDay.map((d) => d.count)).toEqual([400, 400, 200]);
        expect(r.limitedBy).toBe('daily_limit');
    });
    test('outside the sending hours the start moves to the next opening', () => {
        const r = planner.simulate({ ...base, count: 10, startAt: Date.parse('2026-12-05T20:00:00Z'), windows: [{ start: '09:00', end: '17:00' }], limitForDay: () => Infinity });
        expect(new Date(r.startsAt).toISOString()).toBe('2026-12-06T09:00:00.000Z');
        expect(r.limitedBy).toBe('sending_hours');
    });
    test("today's used limit pushes the start to tomorrow", () => {
        const r = planner.simulate({ ...base, count: 10, startAt: Date.parse('2026-12-05T10:00:00Z'), windows: [], limitForDay: () => 100, sentToday: 100 });
        expect(new Date(r.startsAt).toISOString().slice(0, 10)).toBe('2026-12-06');
    });
    test('pace: about 3 per minute at 15–25 s (+ sending time)', () => {
        const r = planner.simulate({ ...base, count: 60, startAt: Date.parse('2026-12-05T10:00:00Z'), windows: [], limitForDay: () => Infinity });
        expect(r.perMessageMs).toBe(23000);
        expect(Math.round((r.finishAt - r.startsAt) / 60000)).toBeGreaterThanOrEqual(22);
        expect(Math.round((r.finishAt - r.startsAt) / 60000)).toBeLessThanOrEqual(24);
    });
    test('overnight hours (22:00–06:00) count as open', () => {
        const open = planner.openMinutes([{ start: '22:00', end: '06:00' }]);
        expect(open[23 * 60]).toBe(true);
        expect(open[3 * 60]).toBe(true);
        expect(open[12 * 60]).toBe(false);
    });
});

describe('policy: sending rules', () => {
    test('defaults and limits', () => {
        const p = campaignPolicy.normalize({ sending: { max_parallel: 9, retry_after_minutes: 0, adaptive_speed: 'false' } });
        expect(p.sending).toEqual({ max_parallel: 3, retry_failed: true, retry_after_minutes: 1, adaptive_speed: false, recheck_rules_minutes: 10 });
    });
});
