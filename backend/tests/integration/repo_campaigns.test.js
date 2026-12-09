/**
 * B-4.3 campaigns / executions domain (tests first): the campaign rows and the active-execution
 * (crash-recovery) rows of db.js, written against the adapter versions and kept green after the port to
 * core/repositories/campaigns.js. Result shapes are pinned exactly, including the odd ones callers may rely
 * on (a missing campaign is `undefined`, not null; delete removes the campaign's messages even when the
 * campaign itself may not be deleted).
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const TAG = 'b43campaigns';
const EXEC = 'b43campaigns_exec';
const N1 = '8801788000951';
const N2 = '8801788000952';
const q = async (sql, params) => (await testQuery(sql, params)).rows;

const cleanup = async () => {
    await testQuery('DELETE FROM messages WHERE campaign_id IN (SELECT id FROM campaigns WHERE name LIKE $1)', [`${TAG}%`]);
    await testQuery('DELETE FROM messages WHERE campaign_id = 999999999');
    await testQuery('DELETE FROM campaigns WHERE name LIKE $1', [`${TAG}%`]);
    await testQuery('DELETE FROM active_executions WHERE id LIKE $1', [`${EXEC}%`]);
};

const create = (over = {}) => db.createScheduledCampaign({
    name: TAG, message: 'hello', target_type: 'group', target_id: 7,
    scheduled_at: new Date(Date.now() - 60000).toISOString(), ...over,
});
const row = async (id) => (await q('SELECT * FROM campaigns WHERE id = $1', [id]))[0];

beforeAll(cleanup);
afterAll(cleanup);

describe('campaign rows', () => {
    test('createScheduledCampaign stores the fields (JSON as JSON, target id as text) and returns { id }', async () => {
        const out = await create({ execution_windows: [{ start: '09:00' }], attachments: [{ url: '/u/a.jpg', type: 'image' }], delayMin: 1000, delayMax: 2000 });
        expect(Object.keys(out)).toEqual(['id']);
        const r = await row(out.id);
        expect(r).toMatchObject({
            name: TAG, message: 'hello', type: 'scheduled', target_type: 'group', target_id: '7', target_name: null,
            status: 'pending', total_recipients: 0, template_id: null, delaymin: 1000, delaymax: 2000,
            execution_windows: [{ start: '09:00' }], respect_execution_windows: 1, attachments: [{ url: '/u/a.jpg', type: 'image' }],
        });
        expect(r.created_at).toBeInstanceOf(Date);
        expect(Math.abs(r.created_at.getTime() - Date.now())).toBeLessThan(60000);
        // no attachments / windows: null and []
        const bare = await row((await create({ type: 'instant' })).id);
        expect(bare).toMatchObject({ type: 'instant', attachments: null, execution_windows: [], delaymin: null });
    });

    test('getScheduledCampaignById joins the template; a missing id is undefined', async () => {
        const { id } = await create();
        const r = await db.getScheduledCampaignById(id);
        expect(r).toMatchObject({ id, name: TAG, template_title: null, template_media_path: null, template_media_type: null });
        expect(await db.getScheduledCampaignById(999999999)).toBeUndefined();
    });

    test('getAllCampaigns / getScheduledCampaigns: newest first, with counts; the queue hides finished ones', async () => {
        const { id: a } = await create({ name: `${TAG}_a` });
        const { id: b } = await create({ name: `${TAG}_b` });
        await db.updateScheduledCampaignStatus(b, 'completed', 3, 0);
        const all = await db.getAllCampaigns();
        const mine = all.filter((r) => r.id === a || r.id === b);
        expect(mine[0]).toMatchObject({ read_count: 0, replied_count: 0, skipped_count: 0, template_title: null });
        expect(all.findIndex((r) => r.id === b)).toBeLessThan(all.findIndex((r) => r.id === a) + 1);
        const queue = await db.getScheduledCampaigns();
        expect(queue.some((r) => r.id === a)).toBe(true);
        expect(queue.some((r) => r.id === b)).toBe(false);
        const everything = await db.getScheduledCampaigns(true);
        expect(everything.some((r) => r.id === b)).toBe(true);
        const ids = everything.map((r) => r.id);
        expect([...ids].sort((x, y) => y - x)).toEqual(ids);
    });

    test('getDueCampaigns: pending scheduled ones whose time has come, with media from attachments', async () => {
        const { id: due } = await create({ name: `${TAG}_due`, attachments: [{ url: '/u/x.png', type: 'image' }] });
        const { id: later } = await create({ name: `${TAG}_later`, scheduled_at: new Date(Date.now() + 3600000).toISOString() });
        const { id: instant } = await create({ name: `${TAG}_instant`, type: 'instant' });
        const rows = await db.getDueCampaigns();
        const mine = rows.find((r) => r.id === due);
        expect(mine).toMatchObject({ media_path: '/u/x.png', media_type: 'image', attachments: [{ url: '/u/x.png', type: 'image' }] });
        expect(rows.some((r) => r.id === later || r.id === instant)).toBe(false);
        const noMedia = rows.find((r) => r.name === TAG && r.attachments && r.attachments.length === 0);
        if (noMedia) expect(noMedia).toMatchObject({ media_path: null, media_type: null });
    });

    test('status, counts, pause / resume, cancel', async () => {
        const { id } = await create();
        expect(await db.updateScheduledCampaignStatus(id, 'running', 2, 1)).toEqual({ changes: 1 });
        expect(await db.updateScheduledCampaignStatus(id, 'running', 2, 1, 50)).toEqual({ changes: 1 });
        expect(await row(id)).toMatchObject({ status: 'running', sent_count: 2, fail_count: 1, total_recipients: 50 });
        expect(await db.updateScheduledCampaignStatus(999999999, 'x')).toEqual({ changes: 0 });

        expect(await db.incrementCampaignFailCount(id, 3)).toEqual({ success: true, changes: 1 });
        expect(await db.incrementCampaignFailCount(id, -5)).toEqual({ success: true, changes: 1 });
        expect((await row(id)).fail_count).toBe(4);

        // pause works only from pending / paused
        expect(await db.toggleScheduledCampaignPause(id, true)).toEqual({ success: false });
        await db.updateScheduledCampaignStatus(id, 'pending', 2, 4);
        expect(await db.toggleScheduledCampaignPause(id, true)).toEqual({ success: true });
        const paused = await row(id);
        expect(paused.status).toBe('paused');
        expect(paused.paused_at).toBeInstanceOf(Date);
        expect(await db.toggleScheduledCampaignPause(id, false)).toEqual({ success: true });
        expect(await row(id)).toMatchObject({ status: 'pending', paused_at: null });

        expect(await db.cancelScheduledCampaign(id)).toEqual({ success: true });
        expect((await row(id)).status).toBe('cancelled');
        expect(await db.cancelScheduledCampaign(id)).toEqual({ success: false });
    });

    test('resumeScheduledCampaign moves the start by the pause length plus extra minutes', async () => {
        const start = new Date(Date.now() + 3600000);
        const { id } = await create({ scheduled_at: start.toISOString() });
        const pausedAt = new Date(Date.now() - 10 * 60000);
        await testQuery(`UPDATE campaigns SET status = 'paused', paused_at = $2 WHERE id = $1`, [id, pausedAt.toISOString()]);
        const out = await db.resumeScheduledCampaign(id, 5);
        expect(Object.keys(out)).toEqual(['success', 'newScheduledAt']);
        expect(out.success).toBe(true);
        const shift = new Date(out.newScheduledAt).getTime() - start.getTime();
        expect(shift).toBeGreaterThanOrEqual(15 * 60000 - 2000);
        expect(shift).toBeLessThan(15 * 60000 + 60000);
        const r = await row(id);
        expect(r).toMatchObject({ status: 'pending', paused_at: null, is_adjusted: 1 });
        expect(r.original_scheduled_at.getTime()).toBe(start.getTime());
        expect(r.scheduled_at.toISOString()).toBe(out.newScheduledAt);

        // not paused: from now (or the start, if later) plus the extra minutes; original start kept
        const again = await db.resumeScheduledCampaign(id, 0);
        expect(again.newScheduledAt).toBe(out.newScheduledAt);
        expect((await row(id)).original_scheduled_at.getTime()).toBe(start.getTime());

        expect(await db.resumeScheduledCampaign(999999999)).toEqual({ success: false, error: 'Campaign not found' });
    });

    test('deleteScheduledCampaign: only finished campaigns; their messages go too', async () => {
        const { id } = await create();
        await q(`INSERT INTO messages (number, text, type, status, campaign_id) VALUES ($1, 'x', 'sent', 'sent', $2)`, [N1, id]);
        // still pending: refused, and nothing is removed (F5: its messages used to be deleted anyway)
        expect(await db.deleteScheduledCampaign(id)).toEqual({ success: false, reason: 'not_finished' });
        expect(await row(id)).toBeDefined();
        expect(await q('SELECT id FROM messages WHERE campaign_id = $1', [id])).toHaveLength(1);
        expect(await db.deleteScheduledCampaign(987654321)).toEqual({ success: false, reason: 'not_found' });
        await db.updateScheduledCampaignStatus(id, 'completed', 1, 0);
        expect(await db.deleteScheduledCampaign(id)).toEqual({ success: true });
        expect(await row(id)).toBeUndefined();
        expect(await q('SELECT id FROM messages WHERE campaign_id = $1', [id])).toHaveLength(0);
    });
});

describe('campaign messages', () => {
    test('bulkInsertCancelledMessages + getCampaignMessages + clearFailedMessagesAndDecrementCount', async () => {
        const { id } = await create();
        expect(await db.bulkInsertCancelledMessages(id, [])).toEqual({ inserted: 0 });
        expect(await db.bulkInsertCancelledMessages(id, null)).toEqual({ inserted: 0 });
        expect(await db.bulkInsertCancelledMessages(id, [{ phone: N1 }, { number: N2 }, N1, ''])).toEqual({ inserted: 3 });
        await q(`INSERT INTO messages (number, text, type, status, campaign_id) VALUES ($1, 'ok', 'sent', 'sent', $2), ($1, 'f', 'sent', 'failed', $2)`, [N2, id]);
        const msgs = await db.getCampaignMessages(id);
        expect(msgs.map((m) => m.number)).toEqual([N1, N2, N1, N2, N2]);
        expect(msgs[0]).toMatchObject({ type: 'outbound', status: 'error', text: 'Cancelled by User', campaign_id: id });
        expect(msgs[0]).toHaveProperty('contactName');
        expect(msgs[0].timestamp).toBeInstanceOf(Date);
        expect(await db.getCampaignMessages(999999999)).toEqual([]);

        await db.updateScheduledCampaignStatus(id, 'completed', 1, 4);
        expect(await db.clearFailedMessagesAndDecrementCount(id, 6)).toEqual({ success: true });
        expect((await db.getCampaignMessages(id)).map((m) => m.text)).toEqual(['ok']);
        expect((await row(id)).fail_count).toBe(0);
    });

    test('a null target rejects with a TypeError', async () => {
        await expect(db.bulkInsertCancelledMessages(999999999, [null])).rejects.toThrow(TypeError);
    });
});

describe('active executions', () => {
    test('save (insert, then update), list with parsed JSON, progress, in-flight, remove', async () => {
        const id = `${EXEC}_1`;
        const base = { id, type: 'campaign', current_index: 0, total_count: 3, status: 'running', target_data: [{ phone: N1 }], payload: { a: 1 } };
        expect(await db.saveActiveExecution(base)).toEqual({ success: true });
        expect(await db.saveActiveExecution({ ...base, current_index: 1, respect_execution_windows: 0 })).toEqual({ success: true });
        const list = await db.getActiveExecutions();
        const mine = list.find((r) => r.id === id);
        expect(mine).toMatchObject({ type: 'campaign', current_index: 1, total_count: 3, status: 'running', target_data: [{ phone: N1 }], payload: { a: 1 }, respect_execution_windows: 0, in_flight_index: null });
        expect(mine.updated_at).toBeInstanceOf(Date);

        expect(await db.markActiveExecutionInFlight(id, 2)).toEqual({ success: true });
        // a null index keeps the progress and the in-flight marker
        expect(await db.updateActiveExecutionProgress(id, null, 'paused')).toEqual({ success: true });
        expect((await db.getActiveExecutions()).find((r) => r.id === id)).toMatchObject({ current_index: 1, in_flight_index: 2, status: 'paused' });
        // a real index saves it and clears the marker; total optional
        expect(await db.updateActiveExecutionProgress(id, 2, undefined, 9)).toEqual({ success: true });
        expect((await db.getActiveExecutions()).find((r) => r.id === id)).toMatchObject({ current_index: 2, in_flight_index: null, status: 'running', total_count: 9 });

        expect(await db.updateActiveExecutionProgress(`${EXEC}_none`, 1)).toEqual({ success: false });
        expect(await db.markActiveExecutionInFlight(`${EXEC}_none`, 1)).toEqual({ success: false });
        expect(await db.removeActiveExecution(id)).toEqual({ success: true });
        expect(await db.removeActiveExecution(id)).toEqual({ success: false });
    });
});

describe('setCampaignExtras', () => {
    test('updates only the given extras; nothing given is 0', async () => {
        const { id } = await create();
        expect(await db.setCampaignExtras(id, {})).toBe(0);
        expect(await db.setCampaignExtras(id)).toBe(0);
        expect(await db.setCampaignExtras(id, { policy: { x: 1 }, variantLabel: 'B', abGroupId: '' })).toBe(1);
        expect(await row(id)).toMatchObject({ policy: { x: 1 }, variant_label: 'B', ab_group_id: null });
        expect(await db.setCampaignExtras(id, { policy: null })).toBe(1);
        expect((await row(id)).policy).toBeNull();
    });
});
