/**
 * F1 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): resuming a paused waiting campaign. The resume dialog says the
 * start moves by the time it was paused (plus any extra minutes picked). With "None" (0 extra) the browser used
 * the general /api/processes/:id/resume route, which did not move the start at all; with +N it used the
 * scheduled route, which did. Both routes now move it by the pause length (+ extra minutes).
 * Also: resumeScheduledCampaign set status 'pending' whatever the status was; a running campaign put back to
 * 'pending' would be started a second time by the scheduler. It now only changes a paused or pending campaign.
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'resume shift test';
const MIN = 60000;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
/** A waiting campaign starting in an hour, paused 10 minutes ago. */
const addPaused = async () => {
    const start = new Date(Date.now() + 60 * MIN);
    const id = (await q(
        `INSERT INTO campaigns (name, message, status, type, target_type, target_id, scheduled_at, paused_at)
         VALUES ($1, 'hi', 'paused', 'scheduled', 'group', '0', $2, now() - interval '10 minutes') RETURNING id`,
        [NAME, start.toISOString()],
    ))[0].id;
    return { id, start };
};
const rowOf = async (id) => (await q(
    'SELECT status, scheduled_at, paused_at, original_scheduled_at FROM campaigns WHERE id = $1', [id],
))[0];
const expectShift = (row, start, minutes) => {
    const shift = new Date(row.scheduled_at).getTime() - start.getTime();
    expect(shift).toBeGreaterThanOrEqual(minutes * MIN - 2000);
    expect(shift).toBeLessThan(minutes * MIN + MIN);
};

afterEach(() => testQuery('DELETE FROM campaigns WHERE name = $1', [NAME]));

describe('resuming a paused waiting campaign moves its start by the pause length', () => {
    test('general route, no extra minutes ("None" in the dialog)', async () => {
        const { id, start } = await addPaused();
        const api = await authedRequest(app, 'manager');
        expect((await api.patch(`/api/processes/${id}/resume`).send({ additional_minutes: 0 })).status).toBe(200);
        const row = await rowOf(id);
        expect(row).toMatchObject({ status: 'pending', paused_at: null });
        expectShift(row, start, 10);
        expect(new Date(row.original_scheduled_at).getTime()).toBe(start.getTime());
    });

    test('general route with extra minutes: pause length + extra', async () => {
        const { id, start } = await addPaused();
        const api = await authedRequest(app, 'manager');
        await api.patch(`/api/processes/${id}/resume`).send({ additional_minutes: 5 });
        expectShift(await rowOf(id), start, 15);
    });

    test('scheduled route, no extra minutes: the same as the general route', async () => {
        const { id, start } = await addPaused();
        const api = await authedRequest(app, 'manager');
        expect((await api.patch(`/api/campaigns/scheduled/${id}/resume`).send({ additional_minutes: 0 })).status).toBe(200);
        expectShift(await rowOf(id), start, 10);
    });
});

describe('resumeScheduledCampaign never puts a started or finished campaign back to pending', () => {
    test.each(['running', 'completed', 'cancelled'])('a %s campaign is left as it is', async (status) => {
        const { id } = await addPaused();
        await testQuery('UPDATE campaigns SET status = $2 WHERE id = $1', [id, status]);
        expect((await db.resumeScheduledCampaign(id, 0)).success).toBe(false);
        expect((await rowOf(id)).status).toBe(status);
    });
});
