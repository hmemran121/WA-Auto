/**
 * F7 (docs/plan/SCHEDULE_TEST.md, 2026-12-09): when the scheduler paused a campaign by itself (e.g. "WhatsApp is
 * not connected"), the reason only reached the server log; the progress dialog just said "Paused — nothing is
 * sent until you resume". The reason is now saved on the running job (active_executions.payload.pause_reason),
 * cleared on resume or a manual pause, and sent with the summary a browser gets after a reload.
 */
'use strict';

const app = require('../../server');
const scheduler = require('../../scheduler');
const db = require('../../db');
const statusHandlers = require('../../socket/handlers/status');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

const NAME = 'pause reason test';
const REASON = 'WhatsApp is not connected. Reconnect it, then resume the campaign.';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const ids = [];
const addRunning = async () => {
    const id = (await q(
        `INSERT INTO campaigns (name, message, status, type, target_type, target_id, scheduled_at)
         VALUES ($1, 'hi', 'running', 'scheduled', 'group', '0', now() - interval '1 minute') RETURNING id`,
        [NAME],
    ))[0].id;
    await db.saveActiveExecution({
        id: String(id), type: 'scheduled', current_index: 0, total_count: 2, status: 'running',
        target_data: [], payload: { name: NAME, message: 'hi' },
    });
    ids.push(id);
    return id;
};
const reasonOf = async (id) => (await q(`SELECT payload->>'pause_reason' AS r FROM active_executions WHERE id = $1`, [String(id)]))[0].r;

afterEach(async () => {
    const done = ids.splice(0);
    done.forEach((id) => scheduler.clearCampaignState(id));
    if (done.length) await testQuery('DELETE FROM active_executions WHERE id = ANY($1)', [done.map(String)]);
    await testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${NAME}%`]);
});

describe('why a running campaign is paused', () => {
    test('an automatic pause saves its reason on the running job', async () => {
        const id = await addRunning();
        await scheduler.pauseScheduledForSafety({ emit: jest.fn() }, db, id, REASON);
        expect(await reasonOf(id)).toBe(REASON);
        // the rest of the saved job is kept (recovery needs it)
        expect((await q(`SELECT payload->>'message' AS m FROM active_executions WHERE id = $1`, [String(id)]))[0].m).toBe('hi');
    });

    test('resume clears it; a manual pause has no reason', async () => {
        const id = await addRunning();
        const api = await authedRequest(app, 'manager');
        await scheduler.pauseScheduledForSafety({ emit: jest.fn() }, db, id, REASON);

        expect((await api.patch(`/api/processes/${id}/resume`)).status).toBe(200);
        expect(await reasonOf(id)).toBeNull();

        await scheduler.pauseScheduledForSafety({ emit: jest.fn() }, db, id, REASON);
        await api.patch(`/api/processes/${id}/resume`);
        expect((await api.patch(`/api/processes/${id}/pause`)).status).toBe(200);
        expect(await reasonOf(id)).toBeNull();
    });

    test('the summary sent after a reload carries the reason, not the payload', () => {
        const summary = statusHandlers.summarizeExecution({
            id: '7', type: 'scheduled', status: 'paused', current_index: 1, total_count: 2,
            target_data: [{ number: '8801700000001' }],
            payload: { name: 'Promo', message: 'hi', pause_reason: REASON },
        });
        expect(summary).toMatchObject({ id: '7', status: 'paused', title: 'Promo', message: 'hi', pause_reason: REASON });
        expect(summary.payload).toBeUndefined();
        expect(summary.target_data).toBeUndefined();
        expect(statusHandlers.summarizeExecution({ id: '8', payload: { name: 'x' } }).pause_reason).toBeNull();
    });
});
