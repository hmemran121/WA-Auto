/**
 * Progress dialog fixes (2026-12-05, docs/plan/PD.md): the live speed control never goes below the anti-ban
 * floor and works on the campaign's own delays; live text edits reach a running scheduled campaign and are
 * saved; the countdown popup can edit a waiting campaign (the route used to call a missing db function).
 */
'use strict';

const app = require('../../server');
const scheduler = require('../../scheduler');
const schedule = require('../../core/repositories/campaign-schedule');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'progress dialog test';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const cleanup = async () => {
    const rows = await q('SELECT id FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
    if (rows.length) await testQuery('DELETE FROM active_executions WHERE id = ANY($1)', [rows.map((r) => String(r.id))]);
    await testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
};
const addCampaign = async (status, message = 'Hello {{name}}') => (await q(
    `INSERT INTO campaigns (name, message, status, target_type, target_id, scheduled_at) VALUES ($1, $2, $3, 'group', '0', now() + interval '1 hour') RETURNING id`,
    [`${NAME} ${status}`, message, status],
))[0].id;

/** Puts a campaign into the scheduler's running state the way runCampaign does (own delays 15–25 s). */
const startRunning = (id, min = 15000, max = 25000) => {
    scheduler.setCampaignPaused(id, true);
    scheduler.setCampaignPaused(id, false);
    scheduler.updateCampaignDelay(id, min, max);
};

beforeAll(cleanup);
afterAll(cleanup);

describe('live delays and speed (anti-ban floor)', () => {
    afterEach(() => { scheduler.clearCampaignState('pd-1'); scheduler.clearCampaignState('pd-2'); });

    test('delays below 5 s are raised to the floor; max stays above min', () => {
        startRunning('pd-1');
        expect(scheduler.updateCampaignDelay('pd-1', 1600, 3000)).toEqual({ ok: true, delayMinMs: 5000, delayMaxMs: 6000 });
        expect(scheduler.getActiveExecutionState()).toMatchObject({ id: 'pd-1', delayMinMs: 5000, delayMaxMs: 6000 });
    });

    test('a campaign that is not running, or bad numbers, are refused', () => {
        expect(scheduler.updateCampaignDelay('pd-none', 8000, 9000)).toMatchObject({ ok: false });
        startRunning('pd-1');
        expect(scheduler.updateCampaignDelay('pd-1', 'abc', 9000)).toMatchObject({ ok: false });
        expect(scheduler.setCampaignSpeed('pd-none', 1)).toMatchObject({ ok: false });
        expect(scheduler.setCampaignSpeed('pd-1', 'fast')).toMatchObject({ ok: false });
    });

    test('speed is a factor on the campaign\'s own delays, 0.5–2, never under 5 s', () => {
        const id = 'pd-2';
        scheduler.setCampaignPaused(id, true);
        scheduler.setCampaignPaused(id, false);
        scheduler.updateCampaignDelay(id, 15000, 25000);
        // runCampaign stores the base delays; emulate that for this unit check
        expect(scheduler.setCampaignSpeed(id, 1)).toEqual({ ok: true, speed: 1, delayMinMs: 15000, delayMaxMs: 25000 });
        expect(scheduler.setCampaignSpeed(id, 2)).toEqual({ ok: true, speed: 2, delayMinMs: 7500, delayMaxMs: 12500 });
        // 5× is capped at 2×; 0.1× at 0.5×
        expect(scheduler.setCampaignSpeed(id, 5)).toMatchObject({ speed: 2, delayMinMs: 7500 });
        expect(scheduler.setCampaignSpeed(id, 0.1)).toMatchObject({ speed: 0.5, delayMinMs: 30000, delayMaxMs: 50000 });
    });

    test('a fast campaign is still held at the floor', () => {
        startRunning('pd-1', 6000, 8000);
        expect(scheduler.setCampaignSpeed('pd-1', 2)).toMatchObject({ ok: true, delayMinMs: 5000, delayMaxMs: 6000 });
    });
});

describe('live text edit of a running scheduled campaign', () => {
    afterEach(() => scheduler.clearCampaignState('pd-3'));

    test('applies only to a running campaign and refuses empty text', () => {
        expect(scheduler.updateScheduledContent('pd-3', 'New text')).toBe(false); // not running
        startRunning('pd-3');
        expect(scheduler.updateScheduledContent('pd-3', '   ')).toBe(false);
        expect(scheduler.updateScheduledContent('pd-3', 'New text')).toBe(true);
        expect(scheduler.getActiveExecutionState()).toMatchObject({ id: 'pd-3', textOverride: 'New text' });
    });

    test('saveLiveMessage stores the text on the campaign and its saved execution', async () => {
        const id = await addCampaign('running');
        await testQuery(
            `INSERT INTO active_executions (id, type, status, payload) VALUES ($1, 'scheduled', 'running', $2::jsonb)`,
            [String(id), JSON.stringify({ name: 'x', message: 'Old' })],
        );
        expect(await schedule.saveLiveMessage(id, 'Edited live')).toBe(true);
        expect((await q('SELECT message FROM campaigns WHERE id = $1', [id]))[0].message).toBe('Edited live');
        expect((await q('SELECT payload FROM active_executions WHERE id = $1', [String(id)]))[0].payload)
            .toMatchObject({ name: 'x', message: 'Edited live' });
    });
});

describe('countdown popup: PATCH /api/campaigns/scheduled/:id', () => {
    test('edits the message and start time of a waiting campaign', async () => {
        const id = await addCampaign('pending');
        const api = await authedRequest(app, 'manager');
        const at = new Date(Date.now() + 2 * 3600000).toISOString();
        const res = await api.patch(`/api/campaigns/scheduled/${id}`).send({ message: 'Updated', scheduled_at: at });
        expect(res.status).toBe(200);
        const row = (await q('SELECT message, scheduled_at FROM campaigns WHERE id = $1', [id]))[0];
        expect(row.message).toBe('Updated');
        expect(new Date(row.scheduled_at).toISOString()).toBe(at);
    });

    test('bad input answers 400 (empty / too long text, a bad time, a bad id); an already running campaign 409', async () => {
        const api = await authedRequest(app, 'manager');
        const pending = await addCampaign('pending');
        expect((await api.patch(`/api/campaigns/scheduled/${pending}`).send({ message: '  ' })).status).toBe(400);
        const long = await api.patch(`/api/campaigns/scheduled/${pending}`).send({ message: 'x'.repeat(4097) });
        expect(long.status).toBe(400);
        expect(long.body.error).toMatch(/longer than 4096/);
        expect((await api.patch(`/api/campaigns/scheduled/${pending}`).send({ scheduled_at: 'soon' })).status).toBe(400);
        expect((await api.patch(`/api/campaigns/scheduled/${pending}`).send({})).status).toBe(400);
        expect((await api.patch('/api/campaigns/scheduled/abc').send({ message: 'x' })).status).toBe(400);
        const running = await addCampaign('running');
        const res = await api.patch(`/api/campaigns/scheduled/${running}`).send({ message: 'x' });
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/already running/);
    });
});
