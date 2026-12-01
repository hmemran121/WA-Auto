/**
 * Message section Phase 1 (reliability) through the real hub with a fake worker:
 *  - live chat events reach only users with chat.view;
 *  - a send that cannot go out (WhatsApp not ready / worker error) is stored as a visible 'failed'
 *    message and reported with the browser's correlation id; a retry replaces the failed copy;
 *  - "delete for everyone" waits for the worker's real answer, keeps an audit copy, and reports
 *    WhatsApp's refusal instead of timing out.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor, authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');

const { httpServer, io } = app;
const NUMBER = '8801788000055';

let url;
let worker;
let operatorSocket;
let accountantSocket;
let manager;
let operatorApi;
const sockets = [];
let deleteReply = () => ({ success: true });
const deleteRequests = [];

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
    }
    return fn();
};
const collect = (socket, event) => {
    const list = [];
    socket.on(event, (d) => list.push(d));
    return list;
};
const setState = async (state) => {
    worker.emit('service_status_update', { state });
    await new Promise((r) => setTimeout(r, 100));
};
const insertSent = async (fields) => {
    const r = await testQuery(
        `INSERT INTO messages (number, text, type, status, whatsapp_id, metadata, timestamp)
         VALUES ($1, $2, 'sent', $3, $4, $5::jsonb, NOW()) RETURNING id`,
        [NUMBER, fields.text || 'hello', fields.status || 'sent', fields.whatsappId || null, fields.metadata ? JSON.stringify(fields.metadata) : null]
    );
    return r.rows[0].id;
};

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery('DELETE FROM messages WHERE number = $1', [NUMBER]);
    await testQuery('DELETE FROM message_deletions WHERE number = $1', [NUMBER]);

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_get_inbox_chats', () => worker.emit('service_inbox_chats_result', { success: true, chats: [] }));
    worker.on('service_delete_message', (d) => {
        deleteRequests.push(d);
        worker.emit('service_delete_result', { whatsappId: d.whatsappId, ...deleteReply(d) });
    });
    await setState('ready');

    operatorSocket = await open({ token: await tokenFor('operator') });
    accountantSocket = await open({ token: await tokenFor('accountant') });
    manager = await authedRequest(app, 'manager');
    operatorApi = await authedRequest(app, 'operator');
});

afterAll((done) => {
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

test('incoming messages reach chat viewers only (not an accountant)', async () => {
    const opGot = collect(operatorSocket, 'new_message');
    const accGot = collect(accountantSocket, 'new_message');
    worker.emit('service_new_message', { from: `${NUMBER}@c.us`, text: 'room check', whatsappId: `false_${NUMBER}@c.us_ROOM1`, notifyName: 'Room' });
    expect(await waitFor(() => opGot.find((m) => m.text === 'room check'))).toBeTruthy();
    await new Promise((r) => setTimeout(r, 300));
    expect(accGot).toEqual([]);
});

test('a send while WhatsApp is not ready fails visibly (stored as failed, reported by correlation id)', async () => {
    await setState('disconnected');
    const errors = collect(operatorSocket, 'message-error');
    const dispatched = collect(worker, 'service_send_message');
    operatorSocket.emit('send-message', { to: NUMBER, text: 'not ready send', correlationId: 'corr_notready_1' });

    const err = await waitFor(() => errors.find((e) => e.correlationId === 'corr_notready_1'));
    expect(err).toMatchObject({ to: NUMBER, error: 'WhatsApp is not connected right now.' });
    expect(err.id).toEqual(expect.any(Number));
    expect(dispatched).toEqual([]);

    const row = (await testQuery('SELECT status, type, whatsapp_id, metadata, correlation_id FROM messages WHERE id = $1', [err.id])).rows[0];
    expect(row).toMatchObject({ status: 'failed', type: 'sent', whatsapp_id: null, correlation_id: 'corr_notready_1' });
    expect(row.metadata.error).toBe('WhatsApp is not connected right now.');

    const list = (await operatorApi.get('/api/messages').expect(200)).body;
    expect(list.find((m) => m.id === err.id)).toMatchObject({ ack: -1, sendError: 'WhatsApp is not connected right now.' });
    await setState('ready');
});

test('a worker send error is stored as failed with the error text, and a retry replaces it', async () => {
    const errors = collect(operatorSocket, 'message-error');
    const deleted = collect(operatorSocket, 'message_deleted');
    const dispatched = new Promise((resolve) => worker.once('service_send_message', resolve));
    operatorSocket.emit('send-message', { to: NUMBER, text: 'will fail', correlationId: 'corr_fail_1' });
    const payload = await dispatched;
    expect(payload.correlationId).toBe('corr_fail_1');

    worker.emit('service_message_result', {
        success: false, error: 'Invalid Target Chat ID provided: something rather long for a status column',
        originalData: payload,
    });
    const err = await waitFor(() => errors.find((e) => e.correlationId === 'corr_fail_1'));
    expect(err.id).toEqual(expect.any(Number));
    const row = (await testQuery('SELECT status, metadata FROM messages WHERE id = $1', [err.id])).rows[0];
    expect(row.status).toBe('failed');
    expect(row.metadata.error).toMatch(/^Invalid Target Chat ID/);

    // retry: the failed copy is removed (audited) and the new attempt goes to the worker
    const again = new Promise((resolve) => worker.once('service_send_message', resolve));
    operatorSocket.emit('send-message', { to: NUMBER, text: 'will fail', correlationId: 'corr_retry_1', retryOf: err.id });
    expect((await again).correlationId).toBe('corr_retry_1');
    expect(await waitFor(() => deleted.find((d) => d.id === err.id))).toBeTruthy();
    expect((await testQuery('SELECT count(*)::int AS n FROM messages WHERE id = $1', [err.id])).rows[0].n).toBe(0);
    const audit = (await testQuery("SELECT reason FROM message_deletions WHERE message_id = $1", [err.id])).rows;
    expect(audit).toEqual([{ reason: 'retry' }]);
});

test('retryOf never removes a message that was really sent', async () => {
    const id = await insertSent({ text: 'really sent', whatsappId: `true_${NUMBER}@c.us_SENTOK1` });
    const again = new Promise((resolve) => worker.once('service_send_message', resolve));
    operatorSocket.emit('send-message', { to: NUMBER, text: 'x', correlationId: 'corr_retry_bad', retryOf: id });
    await again;
    expect((await testQuery('SELECT count(*)::int AS n FROM messages WHERE id = $1', [id])).rows[0].n).toBe(1);
});

test('delete for everyone waits for the worker, archives the message and tells the chat', async () => {
    const wid = `true_${NUMBER}@c.us_DEL1`;
    const id = await insertSent({ text: 'delete me', whatsappId: wid });
    const deleted = collect(operatorSocket, 'message_deleted');
    deleteReply = () => ({ success: true });

    const res = await manager.delete(`/api/messages/${id}`).expect(200);
    expect(res.body.success).toBe(true);
    expect(deleteRequests[deleteRequests.length - 1].whatsappId).toBe(wid);
    expect(await waitFor(() => deleted.find((d) => d.id === id && d.whatsappId === wid))).toBeTruthy();
    expect((await testQuery('SELECT count(*)::int AS n FROM messages WHERE id = $1', [id])).rows[0].n).toBe(0);
    const audit = (await testQuery('SELECT reason, deleted_by, message FROM message_deletions WHERE message_id = $1', [id])).rows[0];
    expect(audit.reason).toBe('delete');
    expect(audit.deleted_by).toBeTruthy();
    expect(audit.message.text).toBe('delete me');
});

test("WhatsApp's refusal is reported (422) and the message is kept", async () => {
    const id = await insertSent({ text: 'too old', whatsappId: `true_${NUMBER}@c.us_DEL2` });
    deleteReply = () => ({ success: false, error: 'WhatsApp no longer allows deleting this message for everyone' });
    const res = await manager.delete(`/api/messages/${id}`).expect(422);
    expect(res.body.error).toMatch(/no longer allows/);
    expect((await testQuery('SELECT count(*)::int AS n FROM messages WHERE id = $1', [id])).rows[0].n).toBe(1);
});

test('a failed (never sent) message is removed without asking WhatsApp; operators cannot delete', async () => {
    const id = await insertSent({ text: 'never sent', status: 'failed', metadata: { error: 'x' } });
    await operatorApi.delete(`/api/messages/${id}`).expect(403);
    const before = deleteRequests.length;
    await manager.delete(`/api/messages/${id}`).expect(200);
    expect(deleteRequests.length).toBe(before);
    expect((await testQuery('SELECT count(*)::int AS n FROM messages WHERE id = $1', [id])).rows[0].n).toBe(0);
});

test('bulk delete uses the same confirmed path and sends the message id to the chat', async () => {
    const wid = `true_${NUMBER}@c.us_BULK1`;
    const id = await insertSent({ text: 'bulk me', whatsappId: wid });
    const deleted = collect(operatorSocket, 'message_deleted');
    deleteReply = () => ({ success: true });
    await manager.post('/api/messages/bulk-delete').send({ whatsappIds: [wid] }).expect(200);
    expect(await waitFor(() => deleted.find((d) => d.whatsappId === wid), 5000)).toMatchObject({ id });
    const audit = (await testQuery('SELECT reason FROM message_deletions WHERE whatsapp_id = $1', [wid])).rows;
    expect(audit).toEqual([{ reason: 'bulk_delete' }]);
});

test('log-only bulk delete (message ids) still works and is audited', async () => {
    const a = await insertSent({ text: 'log a' });
    const b = await insertSent({ text: 'log b' });
    const res = await manager.post('/api/messages/bulk-delete').send({ messageIds: [a, b] }).expect(200);
    expect(res.body).toEqual({ success: true, deleted: 2 });
    expect((await testQuery('SELECT count(*)::int AS n FROM message_deletions WHERE message_id = ANY($1)', [[a, b]])).rows[0].n).toBe(2);
});
