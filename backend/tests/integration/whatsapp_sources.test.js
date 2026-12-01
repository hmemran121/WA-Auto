/**
 * WhatsApp sources (groups / status / channels / broadcast) through the real hub with a fake worker:
 * policy push, Settings API, storage as group chats (never customers), staff replies into groups,
 * and the inbox in-flight guard.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor, authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const db = require('../../db');

const { httpServer, io } = app;
const G1 = { jid: '120363426868963398@g.us', chatKey: '120363426868963398', kind: 'group', name: 'পুরনো কাস্টমার গ্রুপ' };
const G2 = { jid: '120363421171346207@g.us', chatKey: '120363421171346207', kind: 'group', name: 'Random group' };
const CUSTOMER = '8801788000001';

let url;
let worker;
let browser;
let manager;
let operator;
const sockets = [];
const policies = [];
const sends = [];
let inboxRequests = 0;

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
const groupRows = (key) => testQuery('SELECT * FROM messages WHERE number = $1 ORDER BY id', [key]).then((r) => r.rows);

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery("DELETE FROM wa_sources");
    await testQuery("DELETE FROM messages WHERE number IN ($1, $2)", [G1.chatKey, G2.chatKey]);
    await testQuery("UPDATE app_settings SET value = 'selected' WHERE key = 'wa_source_groups'");
    await testQuery("INSERT INTO customers (name, number) VALUES ('পুরনো কাস্টমার', $1) ON CONFLICT (number) DO NOTHING", [CUSTOMER]);

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_source_policy', (p) => policies.push(p));
    worker.on('service_send_message', (d) => sends.push(d));
    worker.on('service_get_inbox_chats', () => { inboxRequests += 1; });
    worker.on('service_list_sources', () => worker.emit('service_sources_result', { sources: [G1, G2] }));
    worker.emit('service_status_update', { state: 'ready' });

    browser = await open({ token: await tokenFor('operator') });
    manager = await authedRequest(app, 'manager');
    operator = await authedRequest(app, 'operator');

    // 'ready' triggers one automatic inbox sync after 2 s: let it happen and finish, so the
    // in-flight guard test below starts from a clean state
    await waitFor(() => inboxRequests >= 1, 4000);
    worker.emit('service_inbox_chats_result', { success: true, chats: [] });
    await new Promise((r) => setTimeout(r, 200));
});

afterAll((done) => {
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

test('the worker gets the policy on connect; new groups are registered switched OFF', async () => {
    expect(await waitFor(() => policies.length > 0)).toBe(true);
    expect(policies[0]).toMatchObject({ groups: 'selected', status: false, channels: false, broadcast: false, allowedGroups: {} });

    const res = await waitFor(async () => {
        const r = await operator.get('/api/wa-sources').expect(200);
        return r.body.sources.length === 2 ? r : null;
    });
    expect(res.body.sources.map((s) => [s.name, s.enabled, s.download_media])).toEqual(
        expect.arrayContaining([[G1.name, false, false], [G2.name, false, false]])
    );
});

test('a switched-off group is dropped by the hub as well (defense in depth)', async () => {
    worker.emit('service_new_message', { chatKind: 'group', chatKey: G1.chatKey, jid: G1.jid, text: 'should not be stored', whatsappId: 'false_g1_off_1' });
    await new Promise((r) => setTimeout(r, 300));
    expect(await groupRows(G1.chatKey)).toEqual([]);
});

test('only managers change the settings; changes are pushed to the worker', async () => {
    await operator.patch(`/api/wa-sources/${encodeURIComponent(G1.jid)}`).send({ enabled: true }).expect(403);
    const before = policies.length;
    await manager.patch(`/api/wa-sources/${encodeURIComponent(G1.jid)}`).send({ enabled: true }).expect(200);
    const pushed = await waitFor(() => policies.length > before && policies[policies.length - 1]);
    expect(pushed.allowedGroups).toEqual({ [G1.jid]: { downloadMedia: false } });
});

test('an enabled group is stored as a group chat with the sender marked; never as a customer', async () => {
    worker.emit('service_new_message', {
        chatKind: 'group', chatKey: G1.chatKey, jid: G1.jid, chatName: G1.name,
        text: 'আজকের ইলিশের দাম কত?', whatsappId: 'false_g1_on_1', senderNumber: CUSTOMER, senderName: 'Rahim',
    });
    const rows = await waitFor(async () => { const r = await groupRows(G1.chatKey); return r.length ? r : null; });
    expect(rows[0]).toMatchObject({ chat_kind: 'group', sender_number: CUSTOMER, sender_name: 'Rahim', type: 'received' });
    const cust = await testQuery('SELECT count(*)::int AS n FROM customers WHERE number = $1', [G1.chatKey]);
    expect(cust.rows[0].n).toBe(0);

    const list = (await operator.get('/api/messages').expect(200)).body;
    const m = list.find((x) => x.whatsapp_id === 'false_g1_on_1');
    expect(m).toMatchObject({ contactName: G1.name, sender_customer_name: 'পুরনো কাস্টমার', chat_kind: 'group' });
});

test('staff replies go into the group; switched-off groups receive nothing', async () => {
    browser.emit('send-message', { to: G1.chatKey, text: 'আজ ১২০০ টাকা কেজি' });
    const sent = await waitFor(() => sends.find((d) => d.text === 'আজ ১২০০ টাকা কেজি'));
    expect(sent.chatId).toBe(G1.jid);

    browser.emit('send-message', { to: G2.chatKey, text: 'to a switched-off group' });
    await new Promise((r) => setTimeout(r, 300));
    expect(sends.find((d) => d.text === 'to a switched-off group')).toBeUndefined();
});

test('switching a group off hides its chat again; groups mode "off" hides every group', async () => {
    await manager.patch(`/api/wa-sources/${encodeURIComponent(G1.jid)}`).send({ enabled: false }).expect(200);
    let list = (await operator.get('/api/messages').expect(200)).body;
    expect(list.find((x) => x.whatsapp_id === 'false_g1_on_1')).toBeUndefined();

    await manager.put('/api/wa-sources/policy').send({ groups: 'all' }).expect(200);
    list = (await operator.get('/api/messages').expect(200)).body;
    expect(list.find((x) => x.whatsapp_id === 'false_g1_on_1')).toBeDefined();

    await manager.put('/api/wa-sources/policy').send({ groups: 'off' }).expect(200);
    list = (await operator.get('/api/messages').expect(200)).body;
    expect(list.find((x) => x.whatsapp_id === 'false_g1_on_1')).toBeUndefined();
    await manager.put('/api/wa-sources/policy').send({ groups: 'nonsense' }).expect(400);
    await manager.put('/api/wa-sources/policy').send({ groups: 'selected', status: true }).expect(200);
    const p = (await operator.get('/api/wa-sources').expect(200)).body.policy;
    expect(p).toMatchObject({ groups: 'selected', status: true, channels: false });
    await manager.put('/api/wa-sources/policy').send({ status: false }).expect(200);
});

test('legacy path: a group id never becomes a customer', async () => {
    const r = await db.addMessage(G2.chatKey, 'legacy worker message', new Date().toISOString(), 'received', 'received', 'false_legacy_g2_1');
    expect(r.skipped).toBe(true);
    const cust = await testQuery('SELECT count(*)::int AS n FROM customers WHERE number = $1', [G2.chatKey]);
    expect(cust.rows[0].n).toBe(0);
});

test('inbox sync: no second request while one is running or within 60 s; manual sync forces', async () => {
    const before = inboxRequests;
    browser.emit('get-inbox-chats', { limit: 80, force: true }); // (the automatic one finished in beforeAll)
    browser.emit('get-inbox-chats', { limit: 80, force: true }); // in flight: dropped
    await new Promise((r) => setTimeout(r, 300));
    expect(inboxRequests - before).toBe(1);
    worker.emit('service_inbox_chats_result', { success: true, chats: [] });
    await new Promise((r) => setTimeout(r, 200));

    const cached = new Promise((resolve) => browser.once('inbox_chats_loaded', resolve));
    browser.emit('get-inbox-chats', { limit: 80 }); // within the cooldown: answered from cache
    expect(await cached).toMatchObject({ cached: true });
    await new Promise((r) => setTimeout(r, 200));
    expect(inboxRequests - before).toBe(1);

    browser.emit('get-inbox-chats', { limit: 80, force: true }); // manual Sync button
    await new Promise((r) => setTimeout(r, 300));
    expect(inboxRequests - before).toBe(2);
    worker.emit('service_inbox_chats_result', { success: true, chats: [] });
});

test('refresh asks the worker for its groups and returns the list', async () => {
    const res = await manager.post('/api/wa-sources/refresh').send({}).expect(200);
    expect(res.body.sources.map((s) => s.jid)).toEqual(expect.arrayContaining([G1.jid, G2.jid]));
});
