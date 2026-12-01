/**
 * Phase A-7: outgoing message storage through the real hub, with a fake WhatsApp worker.
 *  - the lost-message bug (new id bound to an older failed row) is gone
 *  - message_create / result / ACK in any order -> exactly one row, enriched, status forward-only
 *  - correlation ids are assigned by the hub and stored
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const messageStore = require('../../core/messaging/message-store');

const { httpServer, io } = app;
let url;
let worker;
const sockets = [];
// Each test gets its own number, so late async handling of one test's events can never touch another's rows
let NUMBER = '8801755500000';
let numberSeq = 0;

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});

const rowsFor = async (number) => (await testQuery(
    'SELECT id, whatsapp_id, text, status, media_path, correlation_id FROM messages WHERE number = $1 ORDER BY id', [number]
)).rows;

/** Polls until predicate(rows) is true (the hub handles socket events asynchronously). */
const waitForRows = async (number, predicate, ms = 3000) => {
    const end = Date.now() + ms;
    let rows = [];
    while (Date.now() < end) {
        rows = await rowsFor(number);
        if (predicate(rows)) return rows;
        await new Promise((r) => setTimeout(r, 50));
    }
    return rows;
};

const waId = (tag) => `true_${NUMBER}@c.us_3EB0${tag}${Date.now()}`;

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    worker = await open({ serviceToken: getServiceToken() });
    // The hub refuses dashboard sends while WhatsApp is not ready (shown as failed, not lost)
    worker.emit('service_status_update', { state: 'ready' });
    await new Promise((r) => setTimeout(r, 100));
});

beforeEach(async () => {
    numberSeq += 1;
    NUMBER = `88017555${String(numberSeq).padStart(5, '0')}`;
    await testQuery('DELETE FROM messages WHERE number = $1', [NUMBER]);
});

afterAll((done) => {
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

test('regression: a new send is stored even when an older failed send (no id) exists for the number', async () => {
    await testQuery("INSERT INTO messages (number, text, status, type) VALUES ($1, 'old failed', 'error: timeout', 'sent')", [NUMBER]);
    const id = waId('NEW');

    worker.emit('service_outgoing_message_created', { whatsappId: id, to: `${NUMBER}@c.us`, body: 'brand new', ack: 1 });
    worker.emit('service_message_result', { success: true, whatsappId: id, originalData: { to: NUMBER, text: 'brand new' } });

    const rows = await waitForRows(NUMBER, (r) => r.some((x) => x.whatsapp_id === id));
    const old = rows.find((r) => r.text === 'old failed');
    const fresh = rows.find((r) => r.whatsapp_id === id);
    expect(old.whatsapp_id).toBeNull();          // the old row was NOT hijacked
    expect(fresh).toBeDefined();
    expect(fresh.text).toBe('brand new');
    expect(rows).toHaveLength(2);
});

test.each([
    ['result, created, acks', ['result', 'created', 'ack2', 'ack3', 'ack2']],
    ['created, ack3, result', ['created', 'ack3', 'result']],
    ['ack3 before anything, then result, then created', ['ack3', 'result', 'created']],
    ['created, result, late ack2 after ack3', ['created', 'ack3', 'result', 'ack2']],
])('event order: %s -> one row, enriched, status read', async (_label, order) => {
    const id = waId('ORD');
    const events = {
        created: () => worker.emit('service_outgoing_message_created', { whatsappId: id, to: `${NUMBER}@c.us`, body: 'caption text', ack: 1 }),
        result: () => worker.emit('service_message_result', {
            success: true, whatsappId: id,
            originalData: { to: NUMBER, text: 'caption text', mediaUrl: '/uploads/photo.jpg', mediaType: 'image/jpeg', correlationId: 'corr-order' },
        }),
        ack2: () => worker.emit('service_message_ack', { whatsappId: id, ack: 2 }),
        ack3: () => worker.emit('service_message_ack', { whatsappId: id, ack: 3 }),
    };
    for (const e of order) {
        events[e]();
        await new Promise((r) => setTimeout(r, 60));
    }

    const rows = await waitForRows(NUMBER, (r) => r.length === 1 && r[0].status === 'read' && r[0].media_path);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ whatsapp_id: id, status: 'read', media_path: '/uploads/photo.jpg', correlation_id: 'corr-order' });
});

test('concurrent duplicate events for the same id produce exactly one row', async () => {
    const id = waId('DUP');
    await Promise.all([
        messageStore.upsertSentMessage({ whatsappId: id, number: NUMBER, text: 'x' }),
        messageStore.upsertSentMessage({ whatsappId: id, number: NUMBER, text: 'x', mediaPath: '/uploads/a.jpg' }),
        messageStore.upsertSentMessage({ whatsappId: id, number: NUMBER, text: 'x', status: 'delivered' }),
    ]);
    const rows = await rowsFor(NUMBER);
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe('delivered');
    expect(rows[0].media_path).toBe('/uploads/a.jpg');
});

test('the hub assigns a correlation id to every send, and it is stored with the message', async () => {
    const operator = await open({ token: await tokenFor('operator') });
    const dispatched = new Promise((resolve) => worker.once('service_send_message', resolve));
    operator.emit('send-message', { to: NUMBER, text: 'correlated' });
    const payload = await dispatched;
    expect(payload.correlationId).toMatch(/^[0-9a-f-]{36}$/);

    const id = waId('COR');
    worker.emit('service_message_result', { success: true, whatsappId: id, originalData: payload });
    const rows = await waitForRows(NUMBER, (r) => r.some((x) => x.whatsapp_id === id));
    expect(rows.find((r) => r.whatsapp_id === id).correlation_id).toBe(payload.correlationId);
});
