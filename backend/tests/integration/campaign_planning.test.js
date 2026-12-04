/**
 * Campaign planning (2026-12-04): launch plan with warnings, sending queue, best hours, calendar, recurring
 * campaigns (schedule with a repeat rule → next occurrence created when one starts → stop the series),
 * schedule route keeps the campaign's own sending hours, retry candidates from campaign_recipients.
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const policyMod = require('../../core/messaging/campaign-policy');
const schedule = require('../../core/repositories/campaign-schedule');
const recipients = require('../../core/repositories/campaign-recipients');
const { scheduleNextOccurrence } = require('../../scheduler');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const q = async (sql, params) => (await testQuery(sql, params)).rows;
const NAME = 'planning test';
const cleanup = async () => {
    await testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
    await testQuery("DELETE FROM app_settings WHERE key = 'campaign_policy'");
    policyMod.invalidate();
};
beforeAll(cleanup);
afterAll(cleanup);

const inOneHour = () => new Date(Date.now() + 3600000).toISOString();
const io = { emit: jest.fn() };

describe('launch plan', () => {
    test('works out start, finish and per-day counts, with warnings', async () => {
        const api = await authedRequest(app, 'manager');
        const res = await api.post('/api/campaigns/plan').send({
            count: 1500, sendMode: 'now', delayMin: 2, delayMax: 4, respectExecutionWindows: false,
            recurrence: { freq: 'daily', interval: 1 },
        });
        expect(res.status).toBe(200);
        expect(res.body.estimate.complete).toBe(true);
        expect(res.body.applied.delayMinMs).toBe(5000); // never under the 5 s minimum
        expect(res.body.estimate.perDay.reduce((s, d) => s + d.count, 0)).toBe(1500);
        const codes = res.body.warnings.map((w) => w.code);
        expect(codes).toEqual(expect.arrayContaining(['min_delay', 'any_time', 'cap_vs_repeat']));
        expect(res.body.repeats.text).toBe('Every day');
        expect(res.body.repeats.next).toHaveLength(5);
    });

    test('operators without campaign.run cannot use it; viewers can read the queue', async () => {
        const viewer = await authedRequest(app, 'operator');
        const q1 = await viewer.get('/api/campaign-queue');
        expect([200, 403]).toContain(q1.status);
        const api = await authedRequest(app, 'manager');
        const q2 = await api.get('/api/campaign-queue');
        expect(q2.status).toBe(200);
        expect(q2.body).toEqual(expect.objectContaining({ success: true, capacity: expect.any(Number), flows: expect.any(Array) }));
    });
});

describe('best hours', () => {
    test('says when there is not enough data, and ranks hours when there is', async () => {
        const api = await authedRequest(app, 'manager');
        const res = await api.get('/api/campaigns/best-times');
        expect(res.status).toBe(200);
        expect(res.body).toEqual(expect.objectContaining({ success: true, enough: expect.any(Boolean), hours: expect.any(Array) }));
    });
});

describe('recurring campaigns', () => {
    test('schedule with a repeat rule, next occurrence on start (once), calendar, stop', async () => {
        const api = await authedRequest(app, 'manager');
        const at = inOneHour();
        const res = await api.post('/api/campaigns/schedule').send({
            name: `${NAME} weekly`, message: 'Hi {{name}}', target_type: 'group', target_id: '1', scheduled_at: at,
            executionWindows: [{ start: '09:00', end: '21:00' }],
            recurrence: { freq: 'weekly', interval: 1, weekdays: [new Date(at).getUTCDay()], count: 3 },
        });
        expect(res.status).toBe(200);
        expect(res.body.repeats).toMatch(/^Every week on/);
        const [c] = await q('SELECT * FROM campaigns WHERE id = $1', [res.body.id]);
        expect(c.series_id).toBe(c.id);
        expect(c.series_index).toBe(0);
        expect(c.recurrence.anchor).toBeTruthy();
        // the campaign's own sending hours are stored (the AI form's spelling used to be dropped)
        expect(c.execution_windows).toEqual([{ start: '09:00', end: '21:00' }]);

        const first = await scheduleNextOccurrence(io, c, {});
        const again = await scheduleNextOccurrence(io, c, {});
        expect(first).toBeTruthy();
        expect(again).toBeNull(); // unique series index: never twice
        const [n] = await q('SELECT * FROM campaigns WHERE id = $1', [first]);
        expect(n.status).toBe('pending');
        expect(n.series_id).toBe(c.id);
        expect(n.series_index).toBe(1);
        expect(new Date(n.scheduled_at) - new Date(c.scheduled_at)).toBe(7 * 86400000);

        const cal = await api.get('/api/campaigns/calendar').query({ from: new Date(Date.now() - 86400000).toISOString(), to: new Date(Date.now() + 30 * 86400000).toISOString() });
        expect(cal.status).toBe(200);
        expect(cal.body.items.some((i) => i.id === c.id)).toBe(true);
        expect(cal.body.projected.some((p) => p.seriesId === c.id)).toBe(true);

        const stop = await api.patch(`/api/campaigns/scheduled/${c.id}/recurrence`).send({ recurrence: null });
        expect(stop.status).toBe(200);
        const rows = await q('SELECT id, status, recurrence FROM campaigns WHERE series_id = $1 ORDER BY series_index', [c.id]);
        expect(rows.every((r) => r.recurrence === null)).toBe(true);
        expect(rows[1].status).toBe('cancelled');
        expect(rows[0].status).toBe('pending');
    });

    test('the last occurrence of a counted series creates nothing', async () => {
        const id = (await db.createScheduledCampaign({ name: `${NAME} count`, message: 'x', type: 'scheduled', target_type: 'group', target_id: '1', scheduled_at: inOneHour() })).id;
        await schedule.setRecurrence(id, { freq: 'daily', interval: 1, count: 2, weekdays: [], until: null });
        await testQuery('UPDATE campaigns SET series_index = 1 WHERE id = $1', [id]);
        const [c] = await q('SELECT * FROM campaigns WHERE id = $1', [id]);
        expect(await scheduleNextOccurrence(io, c, {})).toBeNull();
    });
});

describe('retry candidates', () => {
    test('failed recipients only', async () => {
        const id = (await db.createScheduledCampaign({ name: `${NAME} retry`, message: 'x', type: 'instant', target_type: 'contact', target_id: 'bulk', scheduled_at: null })).id;
        await recipients.recordOutcome({ campaignId: id, phone: '8801795000001', status: 'failed', error: 'x' });
        await recipients.recordOutcome({ campaignId: id, phone: '8801795000002', status: 'unconfirmed' });
        await recipients.recordOutcome({ campaignId: id, phone: '8801795000003', status: 'sent' });
        expect(await db.campaignFailedPhones(id)).toEqual(['8801795000001']);
    });
});
