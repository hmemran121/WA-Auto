/**
 * Regression: ai_generation_queue.payload is jsonb, and `payload LIKE ...` does not exist in PostgreSQL,
 * so isAIRetryQueuedForNumber and getUnrepliedIncomingMessages threw on every call (the offline
 * recovery of the AI retry worker never ran).
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const A = '8801788000601'; // waiting for a reply
const B = '8801788000602'; // already answered
const C = '8801788000603'; // already in the AI retry queue (number only inside the payload)
const D = '8801788000604'; // AI paused
const E = '8801788000605'; // already in the outbox
const ALL = [A, B, C, D, E];

const cleanup = async () => {
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [ALL]);
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [ALL]);
    await testQuery("DELETE FROM ai_generation_queue WHERE chat_id LIKE 'b43aiq%' OR chat_id = ANY($1)", [ALL]);
    await testQuery('DELETE FROM outgoing_queue WHERE chat_id = ANY($1)', [ALL.map((n) => `${n}@c.us`)]);
};

beforeAll(async () => {
    await cleanup();
    await testQuery("INSERT INTO customers (name, number, ai_paused) VALUES ('Paused', $1, 1)", [D]);
    const msg = (number, type, minutesAgo) => testQuery(
        `INSERT INTO messages (number, text, status, type, "timestamp") VALUES ($1, 'hi', 'read', $2, now() - $3 * interval '1 minute')`,
        [number, type, minutesAgo]);
    await msg(A, 'received', 30);
    await msg(B, 'received', 30);
    await msg(B, 'sent', 20);
    await msg(C, 'received', 30);
    await msg(D, 'received', 30);
    await msg(E, 'received', 30);
    await testQuery("INSERT INTO ai_generation_queue (chat_id, user_message, payload, status) VALUES ('b43aiq-1', 'hi', $1, 'pending')",
        [JSON.stringify({ customerNumber: C, userMessage: 'hi' })]);
    await testQuery("INSERT INTO outgoing_queue (chat_id, text, options, metadata) VALUES ($1, 'reply', '{}', '{}')", [`${E}@c.us`]);
});
afterAll(cleanup);

test('isAIRetryQueuedForNumber finds a task by chat id or by the number inside the payload', async () => {
    expect(await db.isAIRetryQueuedForNumber(C)).toBe(true);
    expect(await db.isAIRetryQueuedForNumber(A)).toBe(false);
    await testQuery("INSERT INTO ai_generation_queue (chat_id, user_message, payload, status) VALUES ($1, 'x', '{}', 'processing')", [A]);
    expect(await db.isAIRetryQueuedForNumber(A)).toBe(true);
    await testQuery("UPDATE ai_generation_queue SET status = 'failed' WHERE chat_id = $1", [A]);
    expect(await db.isAIRetryQueuedForNumber(A)).toBe(false);
    await testQuery('DELETE FROM ai_generation_queue WHERE chat_id = $1', [A]);
});

test('getUnrepliedIncomingMessages: only messages nobody answered, queued or paused', async () => {
    const rows = (await db.getUnrepliedIncomingMessages(24)).filter((r) => ALL.includes(r.number));
    expect(rows.map((r) => r.number)).toEqual([A]);
    expect(rows[0]).toMatchObject({ text: 'hi', contact_name: null, whatsapp_id: null, media_path: null, media_type: null });
    expect((await db.getUnrepliedIncomingMessages(0)).filter((r) => ALL.includes(r.number))).toEqual([]);
});

test('a finished or given-up task covers only the messages before it, not later ones', async () => {
    const mine = async () => (await db.getUnrepliedIncomingMessages(24)).filter((r) => r.number === A);
    await testQuery("INSERT INTO ai_generation_queue (chat_id, user_message, payload, status) VALUES ($1, 'hi', '{}', 'done')", [A]);
    expect(await mine()).toEqual([]);
    await testQuery("UPDATE ai_generation_queue SET created_at = now() - interval '40 minutes' WHERE chat_id = $1", [A]);
    expect(await mine()).toHaveLength(1);
    await testQuery("UPDATE ai_generation_queue SET status = 'failed', retry_count = 1 WHERE chat_id = $1", [A]);
    expect(await mine()).toEqual([]); // still being retried
    await testQuery("UPDATE ai_generation_queue SET retry_count = 5 WHERE chat_id = $1", [A]);
    expect(await mine()).toHaveLength(1);
    await testQuery('DELETE FROM ai_generation_queue WHERE chat_id = $1', [A]);
});
