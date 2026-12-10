/**
 * F3 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): the countdown's overlap button used to add 5 min to the
 * shown campaign. With two campaigns 3 min apart the gap went 3 → 2 → 3… and the warning never cleared,
 * while both campaigns drifted later. The server now moves the campaign to the first start time that is
 * at least 5 min away from every other waiting campaign.
 */
'use strict';

const app = require('../../server');
const schedule = require('../../core/repositories/campaign-schedule');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'overlap test';
const MIN = 60000;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const cleanup = () => testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
const base = Date.now() + 2 * 3600000; // far enough ahead that the scheduler never picks these up
const addCampaign = async (label, minutesFromBase, status = 'pending') => (await q(
    `INSERT INTO campaigns (name, message, status, type, target_type, target_id, scheduled_at)
     VALUES ($1, 'hi', $2, 'scheduled', 'group', '0', $3) RETURNING id`,
    [`${NAME} ${label}`, status, new Date(base + minutesFromBase * MIN).toISOString()],
))[0].id;
const startOf = async (id) => new Date((await q('SELECT scheduled_at FROM campaigns WHERE id = $1', [id]))[0].scheduled_at).getTime();

beforeAll(cleanup);
afterEach(cleanup);

describe('firstFreeStart (pure)', () => {
    const gap = 5 * MIN;
    test('no other campaign near: keeps the start', () => {
        expect(schedule.firstFreeStart(0, [-10 * MIN, 20 * MIN], gap)).toBe(0);
    });
    test('another campaign 3 min later: moves to 5 min after it', () => {
        expect(schedule.firstFreeStart(0, [3 * MIN], gap)).toBe(8 * MIN);
    });
    test('another campaign 2 min earlier: moves to 5 min after it', () => {
        expect(schedule.firstFreeStart(0, [-2 * MIN], gap)).toBe(3 * MIN);
    });
    test('a chain of close campaigns: moves past all of them, whatever their order', () => {
        expect(schedule.firstFreeStart(0, [7 * MIN, 3 * MIN], gap)).toBe(12 * MIN);
    });
    test('exactly 5 min apart is fine', () => {
        expect(schedule.firstFreeStart(0, [5 * MIN, -5 * MIN], gap)).toBe(0);
    });
});

describe('countdown overlap: PATCH /api/campaigns/scheduled/:id/clear-overlap', () => {
    test('clears the overlap in one click; the other campaign then has none either (no ping-pong)', async () => {
        const a = await addCampaign('A', 0);
        const b = await addCampaign('B', 3);
        const api = await authedRequest(app, 'manager');

        const res = await api.patch(`/api/campaigns/scheduled/${a}/clear-overlap`).send({});
        expect(res.status).toBe(200);
        expect(res.body).toMatchObject({ success: true, moved: true });
        expect(await startOf(a)).toBe(base + 8 * MIN);
        expect(new Date(res.body.scheduled_at).getTime()).toBe(base + 8 * MIN);

        const again = await api.patch(`/api/campaigns/scheduled/${b}/clear-overlap`).send({});
        expect(again.status).toBe(200);
        expect(again.body.moved).toBe(false);
        expect(await startOf(b)).toBe(base + 3 * MIN);
    });

    test('moves past a chain of waiting campaigns and ignores cancelled ones', async () => {
        const a = await addCampaign('A', 0);
        await addCampaign('B', 3);
        await addCampaign('C', 9);
        await addCampaign('D cancelled', 14, 'cancelled');
        const api = await authedRequest(app, 'manager');

        const res = await api.patch(`/api/campaigns/scheduled/${a}/clear-overlap`).send({});
        expect(res.status).toBe(200);
        expect(await startOf(a)).toBe(base + 14 * MIN);
    });

    test('a paused campaign can be moved; a running one cannot', async () => {
        const api = await authedRequest(app, 'manager');
        const paused = await addCampaign('paused', 0, 'paused');
        await addCampaign('B', 1);
        expect((await api.patch(`/api/campaigns/scheduled/${paused}/clear-overlap`).send({})).status).toBe(200);
        expect(await startOf(paused)).toBe(base + 6 * MIN);

        const running = await addCampaign('running', 20, 'running');
        const res = await api.patch(`/api/campaigns/scheduled/${running}/clear-overlap`).send({});
        expect(res.status).toBe(409);
        expect((await api.patch('/api/campaigns/scheduled/abc/clear-overlap').send({})).status).toBe(400);
    });
});
