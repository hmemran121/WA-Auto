/**
 * Message section Phase 4 + follow-ups through the real hub:
 *  saved inbox filters (personal + team), response-time report and sender attribution,
 *  browser push subscriptions, product aliases in AI order drafts, no orders for group chats.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor, authedRequest, ensureUser } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const { buildDraftItems } = require('../../core/orders/ai-draft');

const { httpServer, io } = app;
const C1 = '8801788200001';
const C2 = '8801788200002';
const C3 = '8801788200003';
const GROUP = '120363999999999001';

let url;
let worker;
let operator;
let manager;
let accountant;
let operatorUser;
let opSocket;
const sockets = [];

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
const keys = async (api, query) => (await api.get(`/api/conversations?${query}&limit=100`).expect(200)).body.conversations.map((c) => c.chat_key);
const msg = (number, text, type, agoMin, extra = '') => testQuery(
    `INSERT INTO messages (number, text, type, status, timestamp${extra ? ', sent_via, sent_by' : ''})
     VALUES ($1, $2, $3, $3, NOW() - ($4 || ' minutes')::interval${extra ? ', $5, $6' : ''}) RETURNING id`,
    extra ? [number, text, type, String(agoMin), extra.via, extra.by || null] : [number, text, type, String(agoMin)]
);

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [[C1, C2, C3]]);
    await testQuery('DELETE FROM conversations WHERE chat_key = ANY($1)', [[C1, C2, C3]]);
    await testQuery('DELETE FROM chat_views');
    await testQuery('DELETE FROM user_settings');
    await testQuery('DELETE FROM push_subscriptions');
    await testQuery("INSERT INTO customers (name, number, tags) VALUES ('VIP One', $1, '[\"#HighValue\"]'::jsonb) ON CONFLICT (number) DO UPDATE SET tags = EXCLUDED.tags", [C1]);
    await testQuery("INSERT INTO customers (name, number, tags) VALUES ('Plain Two', $1, '[]'::jsonb) ON CONFLICT (number) DO UPDATE SET tags = EXCLUDED.tags", [C2]);

    operatorUser = await ensureUser('operator');
    // C1: customer asked 50 min ago, staff answered after 10 min, customer asked again 5 min ago (waiting)
    await msg(C1, 'দাম কত?', 'received', 50);
    await msg(C1, '১২০০ টাকা', 'sent', 40, { via: 'staff', by: operatorUser.id });
    await msg(C1, 'আর কিছু?', 'received', 5);
    // C2: answered by the AI after 1 minute; last message ours
    await msg(C2, 'hi', 'received', 30);
    await msg(C2, 'হ্যালো!', 'sent', 29, { via: 'ai' });
    // C3: silent for 20 days
    await testQuery("INSERT INTO messages (number, text, type, status, timestamp) VALUES ($1, 'old', 'received', 'received', NOW() - interval '20 days')", [C3]);

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_get_inbox_chats', () => worker.emit('service_inbox_chats_result', { success: true, chats: [] }));
    worker.emit('service_status_update', { state: 'ready' });
    operator = await authedRequest(app, 'operator');
    manager = await authedRequest(app, 'manager');
    accountant = await authedRequest(app, 'accountant');
    opSocket = await open({ token: await tokenFor('operator') });
});

afterAll((done) => {
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

describe('saved inbox filters', () => {
    test('rules are whitelisted; a personal view filters the inbox', async () => {
        await operator.post('/api/chat-views').send({ name: 'x', rules: { evil: "1; DROP TABLE users" } }).expect(400);
        const preview = (await operator.post('/api/chat-views/preview').send({ rules: { tagsAny: ['#HighValue'] } }).expect(200)).body;
        expect(preview.count).toBeGreaterThanOrEqual(1);

        const v = (await operator.post('/api/chat-views').send({ name: 'VIP', icon: '⭐', rules: { tagsAny: ['#HighValue'], waiting: true, junk: 1 } }).expect(200)).body.view;
        expect(v).toMatchObject({ name: 'VIP', icon: '⭐', shared: false, mine: true, rules: { tagsAny: ['#HighValue'], waiting: true } });
        const list = await keys(operator, `view=${v.id}`);
        expect(list).toContain(C1);
        expect(list).not.toContain(C2);

        // another user cannot use or see it
        await manager.get(`/api/conversations?view=${v.id}`).expect(404);
        expect((await manager.get('/api/chat-views').expect(200)).body.views.map((x) => x.id)).not.toContain(v.id);
    });

    test('silent-for and active-within rules', async () => {
        const silent = (await operator.post('/api/chat-views').send({ name: 'চুপ', rules: { silentForDays: 10 } }).expect(200)).body.view;
        const s = await keys(operator, `view=${silent.id}`);
        expect(s).toContain(C3);
        expect(s).not.toContain(C1);
        const active = (await operator.post('/api/chat-views').send({ name: 'আজ', rules: { activeWithinDays: 1 } }).expect(200)).body.view;
        const a = await keys(operator, `view=${active.id}`);
        expect(a).toEqual(expect.arrayContaining([C1, C2]));
        expect(a).not.toContain(C3);
    });

    test('team views: only managers create/edit them; everyone sees them live', async () => {
        await operator.post('/api/chat-views').send({ name: 'Team', rules: { unread: true }, shared: true }).expect(403);
        const changed = [];
        opSocket.on('chat_views_changed', (d) => changed.push(d));
        const team = (await manager.post('/api/chat-views').send({ name: 'Team AI', rules: { waiting: true }, shared: true }).expect(200)).body.view;
        expect(team.shared).toBe(true);
        expect(await waitFor(() => changed.length > 0)).toBe(true);
        const seen = (await operator.get('/api/chat-views').expect(200)).body.views;
        expect(seen.find((x) => x.id === team.id)).toMatchObject({ shared: true, mine: false });
        await operator.put(`/api/chat-views/${team.id}`).send({ name: 'hack' }).expect(403);
        await operator.delete(`/api/chat-views/${team.id}`).expect(403);
        await manager.put(`/api/chat-views/${team.id}`).send({ name: 'Team waiting' }).expect(200);
        await manager.delete(`/api/chat-views/${team.id}`).expect(200);
    });

    test('hidden built-in filters are remembered per user', async () => {
        const r = (await operator.put('/api/chat-views-prefs').send({ hiddenBuiltins: ['groups', 'all', 'bogus'] }).expect(200)).body;
        expect(r.hiddenBuiltins).toEqual(['groups']);
        expect((await operator.get('/api/chat-views').expect(200)).body.hiddenBuiltins).toEqual(['groups']);
        expect((await manager.get('/api/chat-views').expect(200)).body.hiddenBuiltins).toEqual([]);
    });

    test('accountants (no chat access) cannot use filters', async () => {
        await accountant.get('/api/chat-views').expect(403);
    });
});

describe('response-time report', () => {
    test('turns, answer times and who answered; managers only', async () => {
        await operator.get('/api/reports/chat-sla').expect(403);
        const r = (await manager.get('/api/reports/chat-sla?days=1').expect(200)).body;
        expect(r.attribution).toBe(true);
        const staff = r.byResponder.find((x) => x.kind === 'staff' && x.userId === operatorUser.id);
        expect(staff).toMatchObject({ answered: expect.any(Number), name: operatorUser.name });
        expect(staff.medianSec).toBeGreaterThanOrEqual(590);
        const ai = r.byResponder.find((x) => x.kind === 'ai');
        expect(ai.answered).toBeGreaterThanOrEqual(1);
        expect(r.overall.unanswered).toBeGreaterThanOrEqual(1); // C1's second question
        expect(r.overall.turns).toBeGreaterThanOrEqual(3);
        expect(r.byDay.length).toBeGreaterThanOrEqual(1);
    });

    test('a dashboard send is attributed to the staff member; message_create alone says "phone"', async () => {
        const dispatched = new Promise((resolve) => worker.once('service_send_message', resolve));
        opSocket.emit('send-message', { to: C2, text: 'attribution check', correlationId: 'corr_attr_000001' });
        const payload = await dispatched;
        expect(payload).toMatchObject({ sentVia: 'staff', sentBy: operatorUser.id });
        // WhatsApp's message_create may arrive first ("phone"), then our result ("staff") wins
        worker.emit('service_outgoing_message_created', { to: C2, body: 'attribution check', whatsappId: 'true_x@c.us_ATTR1', ack: 1 });
        await waitFor(async () => (await testQuery("SELECT 1 FROM messages WHERE whatsapp_id = 'true_x@c.us_ATTR1'")).rowCount);
        worker.emit('service_message_result', { success: true, whatsappId: 'true_x@c.us_ATTR1', originalData: payload });
        const row = await waitFor(async () => {
            const r = (await testQuery("SELECT sent_via, sent_by FROM messages WHERE whatsapp_id = 'true_x@c.us_ATTR1'")).rows[0];
            return r && r.sent_via === 'staff' ? r : null;
        });
        expect(row).toEqual({ sent_via: 'staff', sent_by: operatorUser.id });
    });
});

describe('browser push', () => {
    test('public key, subscribe (https endpoints only), unsubscribe', async () => {
        const key = (await operator.get('/api/push/public-key').expect(200)).body.publicKey;
        expect(key).toMatch(/^[A-Za-z0-9_-]{80,}$/);
        expect((await operator.get('/api/push/public-key').expect(200)).body.publicKey).toBe(key); // stable
        await operator.post('/api/push/subscribe').send({ subscription: { endpoint: 'http://evil', keys: { p256dh: 'a', auth: 'b' } } }).expect(400);
        const sub = { endpoint: 'https://push.example.test/abc', keys: { p256dh: 'p', auth: 'a' } };
        await operator.post('/api/push/subscribe').send({ subscription: sub }).expect(200);
        await operator.post('/api/push/subscribe').send({ subscription: sub }).expect(200); // idempotent
        expect((await testQuery('SELECT count(*)::int AS n FROM push_subscriptions')).rows[0].n).toBe(1);
        await operator.post('/api/push/unsubscribe').send({ endpoint: sub.endpoint }).expect(200);
        expect((await testQuery('SELECT count(*)::int AS n FROM push_subscriptions')).rows[0].n).toBe(0);
        await accountant.get('/api/push/public-key').expect(403);
    });
});

describe('follow-ups', () => {
    test('product aliases: a local name matches the catalog product', () => {
        const catalog = [
            { id: 1, name: 'Hilsa Fish (Padma)', unit_price: 1200, variants: [], aliases: ['ইলিশ', 'ilish'] },
            { id: 2, name: 'Rui Fish', unit_price: 400, variants: [] },
        ];
        const { items, unmatched } = buildDraftItems([{ name: 'ilish', qty: 2, unit: 'kg' }], catalog);
        expect(unmatched).toEqual([]);
        expect(items[0]).toMatchObject({ productId: 1, name: 'Hilsa Fish (Padma)', grossWeightKg: 2 });
    });

    test('aliases are saved through the product update API', async () => {
        const p = (await testQuery("INSERT INTO intelligent_product_catalog (name, price) VALUES ('P4 Alias Fish', '500') RETURNING id")).rows[0];
        await manager.put(`/api/ai-brain/products/${p.id}`).send({ aliases: 'ইলিশ, ilish , ,ilish' }).expect(200);
        const row = (await testQuery('SELECT aliases FROM intelligent_product_catalog WHERE id = $1', [p.id])).rows[0];
        expect(row.aliases).toEqual(['ইলিশ', 'ilish']);
        await testQuery('DELETE FROM intelligent_product_catalog WHERE id = $1', [p.id]);
    });

    test('a WhatsApp group chat never becomes an order customer', async () => {
        const res = await operator.post(`/api/conversations/${GROUP}/ai/order-draft`).send({}).expect(400);
        expect(res.body.error).toMatch(/group/i);
        const orderService = require('../../core/orders/order-service');
        await expect(orderService.createOrder({ customer: { number: GROUP }, items: [{ name: 'x', qty: 1, price: 1 }], user: null }))
            .rejects.toMatchObject({ code: 'group_chat' });
    });
});
