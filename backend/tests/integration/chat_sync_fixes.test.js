/**
 * Chat sync fixes: groups never become customers through the inbox sync, junk numbers are refused,
 * WhatsApp history is imported only within the retention window, and "load older messages from the
 * phone" is relayed to the worker with rate limits.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const db = require('../../db');

const { httpServer, io } = app;
const GROUP_KEY = '120363400000000777';
const PERSON = '8801799000111';
const HIST = '8801799000222';

let url;
let worker;
let operator;
let accountant;
const sockets = [];
const olderRequests = [];

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const count = async (sql, params) => Number((await testQuery(sql, params)).rows[0].n);

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [[GROUP_KEY, PERSON, HIST, '0']]);
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [[GROUP_KEY, PERSON, HIST, '0']]);

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_request_older_history', (d) => olderRequests.push(d));
    worker.on('service_get_inbox_chats', () => {});
    worker.emit('service_status_update', { state: 'ready' });
    operator = await open({ token: await tokenFor('operator') });
    accountant = await open({ token: await tokenFor('accountant') });
    await sleep(200);
});

afterAll((done) => {
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

test('the inbox sync never turns a group into a customer', async () => {
    worker.emit('service_inbox_chats_result', {
        success: true,
        chats: [
            { chatId: `${GROUP_KEY}@g.us`, phone: GROUP_KEY, name: 'Wholesale Club' },          // isGroup was unreliable
            { chatId: `${GROUP_KEY}@c.us`, phone: GROUP_KEY, name: 'Wholesale Club (mislabelled)' },
            { chatId: `${PERSON}@c.us`, phone: PERSON, name: 'Real Person' },
        ],
    });
    await sleep(500);
    expect(await count('SELECT count(*)::int AS n FROM customers WHERE number = $1', [GROUP_KEY])).toBe(0);
    expect(await count('SELECT count(*)::int AS n FROM conversations WHERE chat_key = $1', [GROUP_KEY])).toBe(0);
    // A WhatsApp thread is a conversation, not a customer
    expect(await count('SELECT count(*)::int AS n FROM conversations WHERE chat_key = $1', [PERSON])).toBe(1);
    expect(await count('SELECT count(*)::int AS n FROM customers WHERE number = $1', [PERSON])).toBe(0);
});

test('numbers that are not phone numbers are refused', async () => {
    expect((await db.syncCustomer('WhatsApp Business', '0')).action).toBe('skipped');
    expect((await db.syncCustomer('Group', GROUP_KEY)).action).toBe('skipped');
    expect((await db.addMessage('0', '/9j/4AAQSkZJRgABAQ', new Date().toISOString(), 'received', 'received')).skipped).toBe(true);
    expect(await count("SELECT count(*)::int AS n FROM customers WHERE number IN ('0', $1)", [GROUP_KEY])).toBe(0);
});

test('WhatsApp history older than the retention window is not imported; the UI learns the phone has more', async () => {
    const loaded = new Promise((resolve) => operator.once('history_loaded', resolve));
    const now = Math.floor(Date.now() / 1000);
    worker.emit('service_history_result', {
        success: true, chatId: HIST, hasOlderOnPhone: true,
        messages: [
            { whatsappId: 'false_hist_recent', text: 'recent', timestamp: now - 3600, fromMe: false },
            { whatsappId: 'false_hist_old', text: 'three years ago', timestamp: now - 3 * 365 * 24 * 3600, fromMe: false },
        ],
    });
    const data = await loaded;
    expect(data.hasOlderOnPhone).toBe(true);
    const rows = (await testQuery('SELECT whatsapp_id FROM messages WHERE number = $1', [HIST])).rows.map((r) => r.whatsapp_id);
    expect(rows).toEqual(['false_hist_recent']);
});

test('"load older messages from the phone" goes to the worker, rate-limited, result relayed', async () => {
    const statuses = [];
    operator.on('older_history_status', (d) => statuses.push(d));

    operator.emit('request-older-history', { chatId: PERSON });
    await sleep(300);
    expect(olderRequests).toEqual([expect.objectContaining({ chatId: PERSON })]);
    expect(statuses[0]).toMatchObject({ chatId: PERSON, status: 'requested' });

    operator.emit('request-older-history', { chatId: PERSON }); // same chat within a minute
    await sleep(300);
    expect(olderRequests).toHaveLength(1);
    expect(statuses[1]).toMatchObject({ status: 'limited' });

    worker.emit('service_older_history_result', { chatId: PERSON, status: 'done', before: 15, after: 65 });
    await sleep(300);
    expect(statuses[2]).toMatchObject({ chatId: PERSON, status: 'done' });
});

test('roles without chat access cannot ask the phone for history', async () => {
    const before = olderRequests.length;
    accountant.emit('request-older-history', { chatId: HIST });
    await sleep(300);
    expect(olderRequests).toHaveLength(before);
});
