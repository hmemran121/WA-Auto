/**
 * F5 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): deleting a campaign from the Scheduled queue's history.
 * The browser removed the row even when the server refused; it now keeps it and shows the server's error,
 * so these answers are what it relies on. The server also deleted a campaign's messages before checking that
 * the campaign may be deleted: a refused delete of a running campaign lost its message records.
 */
'use strict';

const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'history delete test';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const addCampaign = async (status) => {
    const id = (await q(
        `INSERT INTO campaigns (name, message, status, type, target_type, target_id, scheduled_at)
         VALUES ($1, 'hi', $2, 'scheduled', 'group', '0', now() - interval '1 hour') RETURNING id`,
        [`${NAME} ${status}`, status],
    ))[0].id;
    await q(`INSERT INTO messages (number, text, type, status, campaign_id) VALUES ('8801788000961', 'hi', 'sent', 'sent', $1)`, [id]);
    return id;
};
const exists = async (id) => (await q('SELECT 1 FROM campaigns WHERE id = $1', [id])).length === 1;
const messageCount = async (id) => (await q('SELECT count(*)::int AS n FROM messages WHERE campaign_id = $1', [id]))[0].n;

afterEach(async () => {
    const rows = await q('SELECT id FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
    if (rows.length) await testQuery('DELETE FROM messages WHERE campaign_id = ANY($1)', [rows.map((r) => r.id)]);
    await testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
});

describe('DELETE /api/campaigns/scheduled/:id', () => {
    test('a finished campaign is deleted with its messages', async () => {
        const id = await addCampaign('cancelled');
        const api = await authedRequest(app, 'manager');
        const res = await api.delete(`/api/campaigns/scheduled/${id}`);
        expect(res.status).toBe(200);
        expect(res.body.success).toBe(true);
        expect(await exists(id)).toBe(false);
        expect(await messageCount(id)).toBe(0);
    });

    test('a running campaign is refused and keeps its messages', async () => {
        const id = await addCampaign('running');
        const api = await authedRequest(app, 'manager');
        const res = await api.delete(`/api/campaigns/scheduled/${id}`);
        expect(res.status).toBe(409);
        expect(res.body.error).toMatch(/cancelled|completed|failed/);
        expect(await exists(id)).toBe(true);
        expect(await messageCount(id)).toBe(1);
    });

    test('a campaign that is already gone: 404 with a clear message', async () => {
        const id = await addCampaign('completed');
        const api = await authedRequest(app, 'manager');
        expect((await api.delete(`/api/campaigns/scheduled/${id}`)).status).toBe(200);
        const again = await api.delete(`/api/campaigns/scheduled/${id}`);
        expect(again.status).toBe(404);
        expect(again.body.error).toMatch(/not found|already deleted/i);
    });
});
