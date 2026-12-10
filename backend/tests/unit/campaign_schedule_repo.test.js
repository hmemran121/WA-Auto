/**
 * core/repositories/campaign-schedule.js: input checks, defaults and the fallbacks used before the
 * recurrence migration, with the query helpers mocked (the SQL itself runs against PostgreSQL in
 * tests/integration/campaign_planning.test.js and progress_dialog.test.js).
 */
'use strict';

jest.mock('../../core/repositories/base', () => ({ one: jest.fn(), many: jest.fn(), changes: jest.fn() }));
const base = require('../../core/repositories/base');
const repo = require('../../core/repositories/campaign-schedule');

const missingColumn = new Error('column "recurrence" does not exist');
beforeEach(() => jest.clearAllMocks());

test('isMissingRecurrence: only the recurrence / series column errors', () => {
    expect(repo.isMissingRecurrence(missingColumn)).toBe(true);
    expect(repo.isMissingRecurrence(new Error('column c.series_index does not exist'))).toBe(true);
    expect(repo.isMissingRecurrence(new Error('column "name" does not exist'))).toBe(false);
    expect(repo.isMissingRecurrence(null)).toBe(false);
    expect(repo.isMissingRecurrence(undefined)).toBe(false);
});

test('setRecurrence: rule as JSON, null rule stops repeating; id parsed', async () => {
    base.changes.mockResolvedValue(1);
    await repo.setRecurrence('5', { every: 'week' });
    expect(base.changes.mock.calls[0][1]).toEqual([5, '{"every":"week"}']);
    await repo.setRecurrence(5, null);
    expect(base.changes.mock.calls[1][1]).toEqual([5, null]);
});

test('createNextOccurrence: new id, or null when it already existed', async () => {
    base.one.mockResolvedValueOnce({ id: 42 }).mockResolvedValueOnce(null);
    expect(await repo.createNextOccurrence({ id: '7' }, '2026-12-10T08:00:00Z')).toBe(42);
    expect(base.one.mock.calls[0][1]).toEqual([7, '2026-12-10T08:00:00.000Z']);
    expect(await repo.createNextOccurrence({ id: 7 }, Date.UTC(2026, 11, 10))).toBeNull();
});

test('stopSeries: cancels waiting occurrences by default, or only stops repeating', async () => {
    base.changes.mockResolvedValueOnce(1).mockResolvedValueOnce(3);
    expect(await repo.stopSeries('9')).toEqual({ stopped: 1, cancelled: 3 });
    base.changes.mockResolvedValueOnce(1);
    expect(await repo.stopSeries(9, { cancelPending: false })).toEqual({ stopped: 1, cancelled: 0 });
    expect(base.changes).toHaveBeenCalledTimes(3);
});

test('calendar: falls back without the series columns; other errors are thrown', async () => {
    base.many.mockResolvedValueOnce([{ id: 1 }]);
    expect(await repo.calendar('2026-12-01', '2026-12-31')).toEqual([{ id: 1 }]);
    base.many.mockRejectedValueOnce(missingColumn).mockResolvedValueOnce([{ id: 2, recurrence: null }]);
    expect(await repo.calendar('2026-12-01', '2026-12-31')).toEqual([{ id: 2, recurrence: null }]);
    expect(base.many.mock.calls[2][0]).toContain('NULL::jsonb AS recurrence');
    base.many.mockRejectedValueOnce(new Error('boom'));
    await expect(repo.calendar('2026-12-01', '2026-12-31')).rejects.toThrow('boom');
});

test('repeatingSeries: [] without the series columns; other errors are thrown', async () => {
    base.many.mockResolvedValueOnce([{ id: 3 }]);
    expect(await repo.repeatingSeries()).toEqual([{ id: 3 }]);
    base.many.mockRejectedValueOnce(missingColumn);
    expect(await repo.repeatingSeries()).toEqual([]);
    base.many.mockRejectedValueOnce(new Error('boom'));
    await expect(repo.repeatingSeries()).rejects.toThrow('boom');
});

test('pendingBetween: optional campaign to leave out', async () => {
    base.many.mockResolvedValue([]);
    await repo.pendingBetween('2026-12-01', '2026-12-02');
    expect(base.many.mock.calls[0][1][2]).toBeNull();
    await repo.pendingBetween('2026-12-01', '2026-12-02', '11');
    expect(base.many.mock.calls[1][1][2]).toBe(11);
});

test('hourStats: offset defaults to 0; days defaults to 90 and stays within 7–365', async () => {
    base.many.mockResolvedValue([]);
    await repo.hourStats();
    await repo.hourStats('360', '3');
    await repo.hourStats('x', 9999);
    await repo.hourStats(0, 'x');
    expect(base.many.mock.calls.map((c) => c[1])).toEqual([[0, 90], [360, 7], [0, 365], [0, 90]]);
});

describe('updatePending', () => {
    // reason: 'invalid' answers 400 (bad input), 'not_waiting' 409 (the campaign started or is gone)
    test('input checks (nothing is written)', async () => {
        expect(await repo.updatePending('abc', { message: 'hi' })).toEqual({ success: false, reason: 'invalid', error: 'Invalid campaign id' });
        expect(await repo.updatePending(1, { message: '   ' })).toEqual({ success: false, reason: 'invalid', error: 'Message cannot be empty' });
        expect(await repo.updatePending(1, { message: 5 })).toEqual({ success: false, reason: 'invalid', error: 'Message cannot be empty' });
        expect(await repo.updatePending(1, { message: 'x'.repeat(repo.MAX_MESSAGE_CHARS + 1) }))
            .toEqual({ success: false, reason: 'invalid', error: 'Message is longer than 4096 characters' });
        expect(await repo.updatePending(1, { scheduled_at: 'not a date' })).toEqual({ success: false, reason: 'invalid', error: 'Invalid start time' });
        // F2: a start in the past (or now) would make the scheduler start it at the next tick
        expect(await repo.updatePending(1, { scheduled_at: new Date(Date.now() - 60000).toISOString() }))
            .toEqual({ success: false, reason: 'invalid', error: 'Start time must be in the future' });
        expect(await repo.updatePending(1, {})).toEqual({ success: false, reason: 'invalid', error: 'Nothing to update' });
        expect(await repo.updatePending(1)).toEqual({ success: false, reason: 'invalid', error: 'Nothing to update' });
        expect(base.changes).not.toHaveBeenCalled();
    });

    test('message and / or start time; only waiting campaigns change', async () => {
        // relative to now: a fixed date would become "the past" and fail one day (F2)
        const at = new Date(Date.now() + 86400000).toISOString();
        base.changes.mockResolvedValueOnce(1);
        expect(await repo.updatePending('4', { message: 'new', scheduled_at: at })).toEqual({ success: true });
        expect(base.changes.mock.calls[0][0]).toContain('SET message = $2, scheduled_at = $3 WHERE id = $1');
        expect(base.changes.mock.calls[0][1]).toEqual([4, 'new', at]);
        base.changes.mockResolvedValueOnce(0);
        expect(await repo.updatePending(4, { scheduled_at: at }))
            .toEqual({ success: false, reason: 'not_waiting', error: 'Campaign not found or already running' });
        expect(base.changes.mock.calls[1][0]).toContain('SET scheduled_at = $2 WHERE');
    });
});

test('saveLiveMessage: true only when the campaign row changed; the execution is updated either way', async () => {
    base.changes.mockResolvedValueOnce(1).mockResolvedValueOnce(1);
    expect(await repo.saveLiveMessage('8', 'edited')).toBe(true);
    expect(base.changes.mock.calls[1][1]).toEqual(['8', 'edited']);
    base.changes.mockResolvedValueOnce(0).mockResolvedValueOnce(0);
    expect(await repo.saveLiveMessage(8, 'edited')).toBe(false);
});
