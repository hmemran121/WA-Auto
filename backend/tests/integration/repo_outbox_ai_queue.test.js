/**
 * B-4.3 messages domain, part 1 (tests first): outbox (outgoing_queue) and AI retry queue
 * (ai_generation_queue) functions of db.js, written against the adapter versions and kept green after
 * the port. The two jsonb lookups are covered by ai_queue_lookups.test.js.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const CHAT = (i) => `88017880007${i}@c.us`;
const NUM = '8801788000790';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const outRow = async (id) => (await q('SELECT * FROM outgoing_queue WHERE id = $1', [id]))[0];
const aiRow = async (id) => (await q('SELECT * FROM ai_generation_queue WHERE id = $1', [id]))[0];

const cleanup = async () => {
    await testQuery("DELETE FROM outgoing_queue WHERE chat_id LIKE '88017880007%'");
    await testQuery("DELETE FROM ai_generation_queue WHERE chat_id LIKE 'b43aiq2%' OR chat_id = $1", [NUM]);
    await testQuery('DELETE FROM messages WHERE number = $1', [NUM]);
};
beforeAll(cleanup);
afterAll(cleanup);

describe('outbox', () => {
    test('addOutgoingQueue stores JSON (media optional) and resolves { id }', async () => {
        const plain = await db.addOutgoingQueue(CHAT(1), 'hello', null, {}, { customer_number: '8801788000771' });
        expect(Object.keys(plain)).toEqual(['id']);
        expect(await outRow(plain.id)).toMatchObject({
            chat_id: CHAT(1), text: 'hello', media_payload: null, options: {}, metadata: { customer_number: '8801788000771' },
            status: 'pending', retry_count: 0, last_error: null,
        });
        const media = await db.addOutgoingQueue(CHAT(2), null, { url: '/uploads/x.jpg', type: 'image/jpeg' });
        expect(await outRow(media.id)).toMatchObject({ media_payload: { url: '/uploads/x.jpg', type: 'image/jpeg' }, options: {}, metadata: {} });
    });

    test('getPendingFromOutbox: pending first by id; failed only after the backoff; never after 3 tries', async () => {
        const id = async (chat, status, retry, secondsAgo) => (await q(
            `INSERT INTO outgoing_queue (chat_id, text, status, retry_count, updated_at) VALUES ($1, 't', $2, $3, now() - $4 * interval '1 second') RETURNING id`,
            [chat, status, retry, secondsAgo]))[0].id;
        const ids = {
            pending: await id(CHAT(3), 'pending', 0, 0),
            f1Ready: await id(CHAT(4), 'failed', 1, 31),
            f1Wait: await id(CHAT(5), 'failed', 1, 10),
            f2Ready: await id(CHAT(6), 'failed', 2, 91),
            f2Wait: await id(CHAT(7), 'failed', 2, 60),
            f3: await id(CHAT(8), 'failed', 3, 999),
            sending: await id(CHAT(9), 'sending', 0, 999),
        };
        const got = (await db.getPendingFromOutbox(1000)).map((r) => r.id).filter((x) => Object.values(ids).includes(x));
        expect(got).toEqual([ids.pending, ids.f1Ready, ids.f2Ready]);
        const all = await db.getPendingFromOutbox(1000);
        expect(all.map((r) => r.id)).toEqual([...all.map((r) => r.id)].sort((a, b) => a - b));
        expect(await db.getPendingFromOutbox(1)).toHaveLength(1);
    });

    test('updateOutboxStatus: failed adds 1 retry (5 when permanent); other statuses keep the count', async () => {
        const { id } = await db.addOutgoingQueue(CHAT(1), 'retry me');
        expect(await db.updateOutboxStatus(id, 'sending')).toEqual({ changes: 1 });
        expect(await outRow(id)).toMatchObject({ status: 'sending', retry_count: 0, last_error: null });
        await db.updateOutboxStatus(id, 'failed', 'timeout');
        expect(await outRow(id)).toMatchObject({ status: 'failed', retry_count: 1, last_error: 'timeout' });
        await db.updateOutboxStatus(id, 'failed', 'not on WhatsApp', true);
        expect(await outRow(id)).toMatchObject({ retry_count: 6, last_error: 'not on WhatsApp' });
        const before = (await outRow(id)).updated_at.getTime();
        await new Promise((r) => setTimeout(r, 20));
        await db.updateOutboxStatus(id, 'pending');
        expect((await outRow(id)).updated_at.getTime()).toBeGreaterThan(before);
        expect(await db.updateOutboxStatus(-1, 'sending')).toEqual({ changes: 0 });
    });

    test('deleteFromOutbox { changes }', async () => {
        const { id } = await db.addOutgoingQueue(CHAT(1), 'bye');
        expect(await db.deleteFromOutbox(id)).toEqual({ changes: 1 });
        expect(await db.deleteFromOutbox(id)).toEqual({ changes: 0 });
    });

    test('resetStaleOutbox: all sending rows, or only those stuck longer than N minutes', async () => {
        const mk = async (minutesAgo) => (await q(
            `INSERT INTO outgoing_queue (chat_id, text, status, updated_at) VALUES ($1, 's', 'sending', now() - $2 * interval '1 minute') RETURNING id`,
            [CHAT(0), minutesAgo]))[0].id;
        const old = await mk(5);
        const fresh = await mk(1);
        const res = await db.resetStaleOutbox(3);
        expect(Object.keys(res)).toEqual(['changes']);
        expect(res.changes).toBeGreaterThanOrEqual(1);
        expect((await outRow(old)).status).toBe('pending');
        expect((await outRow(fresh)).status).toBe('sending');
        await db.resetStaleOutbox();
        expect((await outRow(fresh)).status).toBe('pending');
    });
});

describe('AI retry queue', () => {
    test('add / pending (oldest first, under 5 tries) / status / delete', async () => {
        const a = await db.addAIRetryTask('b43aiq2-a', 'hello', { customerNumber: NUM, history: 'h' });
        expect(Object.keys(a)).toEqual(['id']);
        expect(await aiRow(a.id)).toMatchObject({ chat_id: 'b43aiq2-a', user_message: 'hello', payload: { customerNumber: NUM, history: 'h' }, status: 'pending', retry_count: 0 });
        const b = await db.addAIRetryTask('b43aiq2-b', 'again', {});
        await testQuery('UPDATE ai_generation_queue SET retry_count = 5 WHERE id = $1', [b.id]);

        const pending = (await db.getPendingAIRetryTasks(1000)).map((r) => r.id);
        expect(pending).toContain(a.id);
        expect(pending).not.toContain(b.id);
        expect(await db.getPendingAIRetryTasks(1)).toHaveLength(1);

        expect(await db.updateAIRetryStatus(a.id, 'processing')).toEqual({ changes: 1 });
        expect(await aiRow(a.id)).toMatchObject({ status: 'processing', retry_count: 0, last_error: null });
        expect((await db.getPendingAIRetryTasks(1000)).map((r) => r.id)).not.toContain(a.id);
        await db.updateAIRetryStatus(a.id, 'failed', 'quota');
        expect(await aiRow(a.id)).toMatchObject({ status: 'failed', retry_count: 1, last_error: 'quota' });

        // a failed task comes back after a pause that grows with the tries (2 min, 4 min, ...), at most 5 tries
        const listed = async () => (await db.getPendingAIRetryTasks(1000)).some((r) => r.id === a.id);
        expect(await listed()).toBe(false);
        await testQuery("UPDATE ai_generation_queue SET updated_at = now() - interval '3 minutes' WHERE id = $1", [a.id]);
        expect(await listed()).toBe(true);
        await testQuery('UPDATE ai_generation_queue SET retry_count = 2 WHERE id = $1', [a.id]);
        expect(await listed()).toBe(false);
        await testQuery("UPDATE ai_generation_queue SET retry_count = 5, updated_at = now() - interval '1 day' WHERE id = $1", [a.id]);
        expect(await listed()).toBe(false);

        expect(await db.deleteAIRetryTask(a.id)).toEqual({ changes: 1 });
        expect(await db.deleteAIRetryTask(a.id)).toEqual({ changes: 0 });
    });

    test('resetStaleAIRetryTasks puts processing tasks back to pending', async () => {
        const { id } = await db.addAIRetryTask('b43aiq2-c', 'x', {});
        await db.updateAIRetryStatus(id, 'processing');
        const res = await db.resetStaleAIRetryTasks();
        expect(res.changes).toBeGreaterThanOrEqual(1);
        expect((await aiRow(id)).status).toBe('pending');
    });

    test('resetStaleAIRetryTasks drops finished and given-up tasks after 7 days', async () => {
        const ids = [];
        for (const [status, tries] of [['done', 0], ['failed', 5], ['failed', 1]]) {
            const { id } = await db.addAIRetryTask('b43aiq2-old', 'x', {});
            await testQuery("UPDATE ai_generation_queue SET status = $2, retry_count = $3, updated_at = now() - interval '8 days' WHERE id = $1", [id, status, tries]);
            ids.push(id);
        }
        await db.resetStaleAIRetryTasks();
        expect(await aiRow(ids[0])).toBeUndefined();
        expect(await aiRow(ids[1])).toBeUndefined();
        expect((await aiRow(ids[2])).status).toBe('failed');
    });

    test('hasRepliedSince: a sent message after the time (number formatted)', async () => {
        await testQuery("INSERT INTO messages (number, text, status, type, \"timestamp\") VALUES ($1, 'answer', 'sent', 'sent', '2026-01-01T10:00:00Z')", [NUM]);
        expect(await db.hasRepliedSince(NUM, '2026-01-01T09:00:00Z')).toBe(true);
        expect(await db.hasRepliedSince(`0${NUM.slice(3)}`, '2026-01-01T09:00:00Z')).toBe(true);
        expect(await db.hasRepliedSince(NUM, '2026-01-01T10:00:00Z')).toBe(false);
        expect(await db.hasRepliedSince('8801788000799', '2000-01-01')).toBe(false);
    });
});
