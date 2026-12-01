/**
 * Conversation-based inbox: every WhatsApp thread (not just the first 80, not just chats with a
 * stored message), newest first, keyset pagination, server search, unread, live updates.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor, authedRequest } = require('../helpers/auth');
const { testQuery, truncateTables } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const db = require('../../db');

const { httpServer, io } = app;
let url;
let worker;
let browser;
let operator;
let accountant;
const sockets = [];
const inboxRequests = [];

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const phone = (i) => `88017660${String(i).padStart(5, '0')}`;
const conv = async (key) => (await testQuery('SELECT * FROM conversations WHERE chat_key = $1', [key])).rows[0];

// 120 threads: more than the old 80 limit; 5 share one timestamp (pagination tie-breaker)
const base = Date.now() - 60 * 60 * 1000;
const threads = Array.from({ length: 120 }, (_, i) => ({
    chatId: `${phone(i)}@c.us`,
    phone: phone(i),
    name: i === 7 ? 'রহিম ফিশ' : `Thread ${i}`,
    unreadCount: i === 3 ? 4 : 0,
    timestamp: new Date(i < 5 ? base : base - i * 60000).toISOString(),
    lastMessage: i === 10 ? { body: 'দাম কত?', timestamp: new Date(base - 10 * 60000).toISOString(), fromMe: false } : null,
}));

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await truncateTables(['conversations']);
    await testQuery("DELETE FROM customers WHERE number LIKE '88017660%'");
    await testQuery("DELETE FROM messages WHERE number LIKE '88017660%'");

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_get_inbox_chats', (d) => inboxRequests.push(d));
    worker.emit('service_status_update', { state: 'ready' });
    browser = await open({ token: await tokenFor('operator') });
    operator = await authedRequest(app, 'operator');
    accountant = await authedRequest(app, 'accountant');
    await sleep(2600); // let the automatic sync on 'ready' fire
});

afterAll((done) => {
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

test('a user sync asks the worker for ALL threads (not the browser\'s 80)', async () => {
    worker.emit('service_inbox_chats_result', { success: true, chats: [] }); // finish the automatic one
    await sleep(200);
    browser.emit('get-inbox-chats', { limit: 80, force: true });
    await sleep(300);
    const last = inboxRequests[inboxRequests.length - 1];
    expect(last.limit).toBeGreaterThanOrEqual(5000);
    expect(last.since).toBeUndefined();
});

test('all 120 threads become conversations; none becomes a customer', async () => {
    worker.emit('service_inbox_chats_result', { success: true, chats: threads, total: 120 });
    await sleep(800);
    expect(Number((await testQuery("SELECT count(*) FROM conversations WHERE chat_key LIKE '88017660%'")).rows[0].count)).toBe(120);
    expect(Number((await testQuery("SELECT count(*) FROM customers WHERE number LIKE '88017660%'")).rows[0].count)).toBe(0);
    expect(await conv(phone(3))).toMatchObject({ unread_count: 4, jid: `${phone(3)}@c.us` });
    expect(await conv(phone(10))).toMatchObject({ last_message_preview: 'দাম কত?', last_direction: 'in' });
});

test('pagination: newest first, 50 per page, nothing missing or duplicated (incl. equal timestamps)', async () => {
    const seen = [];
    let cursor = null;
    let pages = 0;
    do {
        const q = cursor ? `?limit=50&cursor=${encodeURIComponent(cursor)}` : '?limit=50';
        const res = await operator.get(`/api/conversations${q}`).expect(200);
        seen.push(...res.body.conversations.filter((c) => c.chat_key.startsWith('88017660')).map((c) => c.chat_key));
        cursor = res.body.nextCursor;
        pages += 1;
    } while (cursor && pages < 10);
    expect(new Set(seen).size).toBe(120);
    expect(seen.length).toBe(120);
    expect(seen.slice(0, 5).sort()).toEqual([0, 1, 2, 3, 4].map(phone)); // the 5 newest (same timestamp) first
});

test('server-side search by name or number', async () => {
    const byName = await operator.get(`/api/conversations?search=${encodeURIComponent('রহিম')}`).expect(200);
    expect(byName.body.conversations.map((c) => c.chat_key)).toEqual([phone(7)]);
    const byNumber = await operator.get(`/api/conversations?search=${phone(119)}`).expect(200);
    expect(byNumber.body.conversations.map((c) => c.chat_key)).toEqual([phone(119)]);
});

test('a live message moves the chat to the top with preview and unread; replying clears unread', async () => {
    await db.addMessage(phone(110), 'নতুন অর্ডার দিতে চাই', new Date().toISOString(), 'received', 'received', `false_conv_live_${Date.now()}`);
    const top = (await operator.get('/api/conversations?limit=1').expect(200)).body.conversations[0];
    expect(top).toMatchObject({ chat_key: phone(110), last_message_preview: 'নতুন অর্ডার দিতে চাই', last_direction: 'in', unread_count: 1 });

    await db.addMessage(phone(110), 'জি, বলুন', new Date().toISOString(), 'sent', 'sent', `true_conv_reply_${Date.now()}`);
    expect(await conv(phone(110))).toMatchObject({ unread_count: 0, last_direction: 'out' });
});

test('imported history does not count as unread', async () => {
    const before = (await conv(phone(50))).unread_count;
    await db.addMessage(phone(50), 'old message', new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString(), 'received', 'received', `false_conv_old_${Date.now()}`);
    expect((await conv(phone(50))).unread_count).toBe(before);
});

test('opening a chat marks it read', async () => {
    await operator.post(`/api/conversations/${phone(3)}/read`).send({}).expect(200);
    expect((await conv(phone(3))).unread_count).toBe(0);
});

test('only roles with chat access see the inbox', async () => {
    await accountant.get('/api/conversations').expect(403);
});
