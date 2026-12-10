/**
 * F2 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): creating a scheduled campaign refuses a start time in the past
 * (400), but editing one (PATCH /api/campaigns/scheduled/:id) accepted it, and the campaign then started at the
 * scheduler's next minute tick. An edit now refuses a start time that is not in the future, like create.
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'past start test';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const addPending = async () => (await q(
    `INSERT INTO campaigns (name, message, status, type, target_type, target_id, scheduled_at)
     VALUES ($1, 'hi', 'pending', 'scheduled', 'group', '0', now() + interval '1 hour') RETURNING id, scheduled_at`,
    [NAME],
))[0];
const startOf = async (id) => new Date((await q('SELECT scheduled_at FROM campaigns WHERE id = $1', [id]))[0].scheduled_at).getTime();

afterEach(() => testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]));

describe('editing a waiting campaign: PATCH /api/campaigns/scheduled/:id', () => {
    test('refuses a start time in the past and leaves the campaign as it was', async () => {
        const row = await addPending();
        const api = await authedRequest(app, 'manager');

        const res = await api.patch(`/api/campaigns/scheduled/${row.id}`).send({ scheduled_at: new Date(Date.now() - 3600000).toISOString() });
        expect(res.status).toBe(400);
        expect(res.body.error).toMatch(/future/i);
        expect(await startOf(row.id)).toBe(new Date(row.scheduled_at).getTime());
    });

    test('refuses "now" too (it would start at the next tick, like a past time)', async () => {
        const row = await addPending();
        const api = await authedRequest(app, 'manager');
        const res = await api.patch(`/api/campaigns/scheduled/${row.id}`).send({ scheduled_at: new Date().toISOString() });
        expect(res.status).toBe(400);
    });

    test('still accepts a future start time', async () => {
        const row = await addPending();
        const api = await authedRequest(app, 'manager');
        const at = new Date(Date.now() + 2 * 3600000).toISOString();
        expect((await api.patch(`/api/campaigns/scheduled/${row.id}`).send({ scheduled_at: at })).status).toBe(200);
        expect(await startOf(row.id)).toBe(new Date(at).getTime());
    });
});
