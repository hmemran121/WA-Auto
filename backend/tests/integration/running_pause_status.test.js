/**
 * F6 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): pausing a RUNNING scheduled campaign (by the user, or by the
 * scheduler itself, e.g. "WhatsApp is not connected") left the campaign row as 'running' with paused_at NULL,
 * so the Scheduled queue showed it as "Live". The row now keeps status 'running' and stamps paused_at while it
 * is paused. It must never go back to 'pending': the scheduler would then start it a second time.
 */
'use strict';

const app = require('../../server');
const scheduler = require('../../scheduler');
const db = require('../../db');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'running pause test';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const ids = [];
const addCampaign = async (status) => {
    const at = status === 'pending' ? "now() + interval '1 hour'" : "now() - interval '1 minute'";
    const id = (await q(
        `INSERT INTO campaigns (name, message, status, type, target_type, target_id, scheduled_at)
         VALUES ($1, 'hi', $2, 'scheduled', 'group', '0', ${at}) RETURNING id`,
        [`${NAME} ${status}`, status],
    ))[0].id;
    ids.push(id);
    return id;
};
const rowOf = async (id) => (await q('SELECT status, paused_at FROM campaigns WHERE id = $1', [id]))[0];

afterEach(async () => {
    ids.splice(0).forEach((id) => scheduler.clearCampaignState(id));
    await testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
});

describe('a running campaign that is paused stays running, with paused_at set', () => {
    test('auto-pause (send gate / safety) stamps paused_at and refreshes the queue', async () => {
        const id = await addCampaign('running');
        const io = { emit: jest.fn() };

        await scheduler.pauseScheduledForSafety(io, db, id, 'WhatsApp is not connected.');

        const row = await rowOf(id);
        expect(row.status).toBe('running');
        expect(row.paused_at).toBeInstanceOf(Date);
        expect(io.emit).toHaveBeenCalledWith('scheduled_campaigns_changed');
        expect(io.emit).toHaveBeenCalledWith('execution_state_changed', expect.objectContaining({ state: 'paused' }));
    });

    test('pause / resume by the user: paused_at set then cleared, never back to pending', async () => {
        const id = await addCampaign('running');
        const api = await authedRequest(app, 'manager');

        expect((await api.patch(`/api/processes/${id}/pause`)).status).toBe(200);
        let row = await rowOf(id);
        expect(row.status).toBe('running');
        expect(row.paused_at).toBeInstanceOf(Date);

        expect((await api.patch(`/api/processes/${id}/resume`)).status).toBe(200);
        row = await rowOf(id);
        expect(row).toEqual({ status: 'running', paused_at: null });
        expect((await db.getDueCampaigns()).map((c) => c.id)).not.toContain(id);
    });

    test('a waiting (pending) campaign still pauses to paused and resumes to pending', async () => {
        const id = await addCampaign('pending');
        const api = await authedRequest(app, 'manager');

        await api.patch(`/api/processes/${id}/pause`);
        expect((await rowOf(id)).status).toBe('paused');
        await api.patch(`/api/processes/${id}/resume`);
        expect(await rowOf(id)).toEqual({ status: 'pending', paused_at: null });
    });

    test('finished campaigns are never touched', async () => {
        const id = await addCampaign('completed');
        expect(await db.setRunningCampaignPaused(id, true)).toEqual({ success: false });
        expect(await rowOf(id)).toEqual({ status: 'completed', paused_at: null });
    });
});
