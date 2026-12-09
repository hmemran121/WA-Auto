/**
 * F8 (docs/plan/SCHEDULE_TEST.md, 2026-12-09), through the real hub with a fake worker: a message from WhatsApp's
 * own system account (0@c.us) was stored as a chat with the number "0", the AI auto-reply answered it, and the
 * outbox sent that reply to 0@c.us (seen on the live app). Such a message is now ignored before anything is
 * stored or answered; a message from a person is handled as before.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');

const { httpServer, io } = app;
const PERSON = '8801788000962';
const sockets = [];
let url;
let worker;
let operatorSocket;

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const rows = async (sql, params) => (await testQuery(sql, params)).rows;
const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
    }
    return fn();
};
const cleanUp = async () => {
    await testQuery(`DELETE FROM messages WHERE number IN ('0', $1)`, [PERSON]);
    await testQuery(`DELETE FROM outgoing_queue WHERE chat_id LIKE '0@%' OR chat_id LIKE $1`, [`${PERSON}%`]);
    await testQuery('DELETE FROM customers WHERE number = $1', [PERSON]);
};

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await cleanUp();
    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_get_inbox_chats', () => worker.emit('service_inbox_chats_result', { success: true, chats: [] }));
    worker.emit('service_status_update', { state: 'ready' });
    operatorSocket = await open({ token: await tokenFor('operator') });
});

afterAll(async () => {
    await cleanUp();
    sockets.forEach((s) => s.close());
    await new Promise((done) => io.close(() => done()));
});

test('a message from 0@c.us is not stored, not shown, not answered and nothing is queued for 0@c.us', async () => {
    // messages.addMessage already refused to store "0", but the handler went on: it showed the browser a chat
    // "0" and ran the AI auto-reply for it (here the AI is off, so the reply itself is covered by the outbox test)
    const shown = [];
    operatorSocket.on('new_message', (m) => shown.push(m.number));
    worker.emit('service_new_message', {
        from: '0@c.us', text: 'Your security code with a contact changed.', whatsappId: 'false_0@c.us_SYS1', notifyName: 'WhatsApp',
    });
    // a person right after it: proves the handler ran (and that people are still handled)
    worker.emit('service_new_message', {
        from: `${PERSON}@c.us`, text: 'ilish ache?', whatsappId: `false_${PERSON}@c.us_P1`, notifyName: 'Person',
    });
    expect(await waitFor(async () => (await rows('SELECT id FROM messages WHERE number = $1', [PERSON])).length)).toBe(1);
    await new Promise((r) => setTimeout(r, 300));

    expect(shown).toEqual([PERSON]);
    expect(await rows(`SELECT id FROM messages WHERE number = '0'`)).toEqual([]);
    expect(await rows(`SELECT id FROM outgoing_queue WHERE chat_id LIKE '0@%'`)).toEqual([]);
});
