/**
 * Message section Phase 2 (team inbox) + Phase 3 (chat AI) through the real hub.
 * The AI model is replaced by a fake (jest.spyOn on ai-service.executeAITask), so the routes, the
 * prompts' parsing and the storage are tested without calling Gemini.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { io: connect } = require('socket.io-client');
const app = require('../../server');
const aiService = require('../../ai-service');
const { tokenFor, authedRequest, ensureUser } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const { UPLOADS_DIR } = require('../../utils/uploads');

const { httpServer, io } = app;
const A = '8801788100001';
const B = '8801788100002';
const C = '8801788100003';

let url;
let worker;
let operator;
let manager;
let accountant;
let operatorUser;
let managerUser;
let operatorSocket;
let managerSocket;
let accountantSocket;
const sockets = [];
const createdFiles = [];
let fakeAnswer = () => '';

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
const keysOf = async (api, filter) => (await api.get(`/api/conversations?filter=${filter}&limit=100`).expect(200)).body.conversations.map((c) => c.chat_key);
const msg = (number, text, type = 'received', extra = {}) => testQuery(
    `INSERT INTO messages (number, text, type, status, timestamp, media_path, media_type)
     VALUES ($1, $2, $3, $3, NOW() - ($4 || ' seconds')::interval, $5, $6) RETURNING id`,
    [number, text, type, String(extra.agoSec || 0), extra.mediaPath || null, extra.mediaType || null]
).then((r) => r.rows[0].id);

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [[A, B, C]]);
    await testQuery('DELETE FROM chat_notes WHERE chat_key = ANY($1)', [[A, B, C]]);
    await testQuery('DELETE FROM conversations WHERE chat_key = ANY($1)', [[A, B, C]]);
    await testQuery("DELETE FROM intelligent_product_catalog WHERE name LIKE 'P23 %'");

    // A: customer wrote last (waiting); B: we answered last; C: will be snoozed
    await msg(A, 'ইলিশের দাম কত?', 'received', { agoSec: 30 });
    await msg(B, 'hello', 'received', { agoSec: 60 });
    await msg(B, 'জি বলুন', 'sent', { agoSec: 50 });
    await msg(C, 'kal call dio', 'received', { agoSec: 40 });

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_get_inbox_chats', () => worker.emit('service_inbox_chats_result', { success: true, chats: [] }));
    worker.emit('service_status_update', { state: 'ready' });

    operator = await authedRequest(app, 'operator');
    manager = await authedRequest(app, 'manager');
    accountant = await authedRequest(app, 'accountant');
    operatorUser = await ensureUser('operator');
    managerUser = await ensureUser('manager');
    operatorSocket = await open({ token: await tokenFor('operator') });
    managerSocket = await open({ token: await tokenFor('manager') });
    accountantSocket = await open({ token: await tokenFor('accountant') });

    // business context comes from the vector index (embeddings over the network): not in tests
    jest.spyOn(require('../../vector-service'), 'getUnifiedContext').mockResolvedValue('[CATALOG] ইলিশ মাছ ১২০০ টাকা/কেজি');
    jest.spyOn(aiService, 'executeAITask').mockImplementation(async (task, fn) => {
        const model = {
            generateContent: async (input) => ({ response: { text: () => fakeAnswer(task, input), usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } } }),
        };
        return (await fn(model)).finalOutput;
    });
});

afterAll((done) => {
    jest.restoreAllMocks();
    for (const f of createdFiles) { try { fs.unlinkSync(f); } catch (e) { /* gone */ } }
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

describe('assignment', () => {
    test('staff take an unassigned chat and give it up; everyone sees the change', async () => {
        const seen = collect(managerSocket, 'conversation_updated');
        const res = await operator.put(`/api/conversations/${A}/assign`).send({ userId: operatorUser.id }).expect(200);
        expect(res.body).toMatchObject({ chat_key: A, assigned_to: operatorUser.id, assignee_name: operatorUser.name });
        expect(await waitFor(() => seen.find((u) => u.chat_key === A && u.assigned_to === operatorUser.id))).toBeTruthy();
        expect(await keysOf(operator, 'mine')).toContain(A);
        expect(await keysOf(operator, 'unassigned')).not.toContain(A);

        await operator.put(`/api/conversations/${A}/assign`).send({ userId: null }).expect(200);
        expect(await keysOf(operator, 'mine')).not.toContain(A);
    });

    test('staff cannot give chats to others or take someone else\'s chat; managers can', async () => {
        await operator.put(`/api/conversations/${B}/assign`).send({ userId: managerUser.id }).expect(403);
        await manager.put(`/api/conversations/${B}/assign`).send({ userId: managerUser.id }).expect(200);
        const r = await operator.put(`/api/conversations/${B}/assign`).send({ userId: operatorUser.id }).expect(403);
        expect(r.body.error).toMatch(/someone else/);
        await manager.put(`/api/conversations/${B}/assign`).send({ userId: operatorUser.id }).expect(200);
        expect(await keysOf(operator, 'mine')).toContain(B);
        await accountant.put(`/api/conversations/${B}/assign`).send({ userId: null }).expect(403);
    });

    test('a chat cannot be given to someone without chat access', async () => {
        const acc = await ensureUser('accountant');
        await manager.put(`/api/conversations/${A}/assign`).send({ userId: acc.id }).expect(400);
    });

    test('the agents list has only people who can read chats', async () => {
        const agents = (await operator.get('/api/chat/agents').expect(200)).body.agents;
        const roles = new Set(agents.map((a) => a.role));
        expect(roles.has('accountant')).toBe(false);
        expect(agents.map((a) => a.id)).toEqual(expect.arrayContaining([operatorUser.id, managerUser.id]));
    });
});

describe('inbox filters', () => {
    test('"waiting" = the customer wrote last', async () => {
        const waiting = await keysOf(operator, 'waiting');
        expect(waiting).toContain(A);
        expect(waiting).not.toContain(B);
    });
});

describe('notes', () => {
    test('notes are shared live, only authors (or managers) delete them', async () => {
        const live = collect(managerSocket, 'chat_note_added');
        const hidden = collect(accountantSocket, 'chat_note_added');
        const note = (await operator.post(`/api/conversations/${A}/notes`).send({ body: 'কাল সকালে কল দিতে বলেছে' }).expect(200)).body.note;
        expect(note).toMatchObject({ chat_key: A, user_id: operatorUser.id, body: 'কাল সকালে কল দিতে বলেছে' });
        expect(await waitFor(() => live.find((n) => n.id === note.id))).toBeTruthy();
        await new Promise((r) => setTimeout(r, 200));
        expect(hidden).toEqual([]);

        const list = (await operator.get(`/api/conversations/${A}/notes`).expect(200)).body.notes;
        expect(list.map((n) => n.id)).toContain(note.id);
        await operator.post(`/api/conversations/${A}/notes`).send({ body: '   ' }).expect(400);

        const mgrNote = (await manager.post(`/api/conversations/${A}/notes`).send({ body: 'manager note' }).expect(200)).body.note;
        await operator.delete(`/api/chat-notes/${mgrNote.id}`).expect(403);
        await manager.delete(`/api/chat-notes/${note.id}`).expect(200);
        await operator.get(`/api/conversations/${A}/notes`).expect(200).then((r) => expect(r.body.notes.map((n) => n.id)).not.toContain(note.id));
    });
});

describe('follow-up reminders', () => {
    test('a snoozed chat leaves the inbox until it is due, then comes back with a reminder', async () => {
        await operator.put(`/api/conversations/${C}/snooze`).send({ until: new Date(Date.now() - 1000).toISOString() }).expect(400);
        const until = new Date(Date.now() + 3600 * 1000).toISOString();
        await operator.put(`/api/conversations/${C}/snooze`).send({ until, note: 'call back' }).expect(200);
        expect(await keysOf(operator, 'all')).not.toContain(C);
        expect(await keysOf(operator, 'snoozed')).toContain(C);

        const reminders = collect(operatorSocket, 'chat_reminder_due');
        await testQuery("UPDATE conversations SET snoozed_until = NOW() - interval '1 second' WHERE chat_key = $1", [C]);
        const due = await app.runChatReminderTick();
        expect(due.map((d) => d.chat_key)).toContain(C);
        expect(await waitFor(() => reminders.find((r) => r.chat_key === C && r.note === 'call back'))).toBeTruthy();
        expect(await keysOf(operator, 'all')).toContain(C);
        expect(await keysOf(operator, 'snoozed')).not.toContain(C);
    });

    test('the customer writing again wakes a snoozed chat', async () => {
        await operator.put(`/api/conversations/${C}/snooze`).send({ until: new Date(Date.now() + 3600 * 1000).toISOString() }).expect(200);
        worker.emit('service_new_message', { from: `${C}@c.us`, text: 'ami abar likhlam', whatsappId: `false_${C}@c.us_WAKE1`, notifyName: 'C' });
        expect(await waitFor(async () => (await keysOf(operator, 'all')).includes(C))).toBe(true);
    });
});

describe('message search', () => {
    test('finds text across chats or inside one chat', async () => {
        const all = (await operator.get(`/api/messages/search?q=${encodeURIComponent('ইলিশের')}`).expect(200)).body.results;
        expect(all.map((r) => r.number)).toContain(A);
        const inB = (await operator.get(`/api/messages/search?q=${encodeURIComponent('ইলিশের')}&chat=${B}`).expect(200)).body.results;
        expect(inB).toEqual([]);
        await operator.get('/api/messages/search?q=a').expect(400);
        await accountant.get('/api/messages/search?q=hello').expect(403);
    });
});

describe('typing indicator', () => {
    test('other staff see who is typing; the typist and accountants do not', async () => {
        const mgr = collect(managerSocket, 'agent_typing');
        const self = collect(operatorSocket, 'agent_typing');
        const acc = collect(accountantSocket, 'agent_typing');
        operatorSocket.emit('chat-typing', { chatKey: A });
        expect(await waitFor(() => mgr.find((t) => t.chatKey === A && t.userId === operatorUser.id))).toBeTruthy();
        await new Promise((r) => setTimeout(r, 200));
        expect(self).toEqual([]);
        expect(acc).toEqual([]);
    });
});

describe('chat AI (fake model)', () => {
    test('reply suggestions: 3 drafts from the chat; accountants cannot ask', async () => {
        let seenPrompt = '';
        fakeAnswer = (task, input) => { seenPrompt = String(input); return '```json\n["ইলিশ আজ ১২০০ টাকা কেজি।", "কত কেজি লাগবে?", "অর্ডার করবেন?"]\n```'; };
        const res = await operator.post(`/api/conversations/${A}/ai/suggest`).send({}).expect(200);
        expect(res.body.suggestions).toEqual(['ইলিশ আজ ১২০০ টাকা কেজি।', 'কত কেজি লাগবে?', 'অর্ডার করবেন?']);
        expect(seenPrompt).toContain('Customer: ইলিশের দাম কত?');
        await accountant.post(`/api/conversations/${A}/ai/suggest`).send({}).expect(403);
    });

    test('summary: saved once, reused while nothing is new, updated with only the new messages', async () => {
        await testQuery("INSERT INTO customers (name, number) VALUES ('Summary Test', $1) ON CONFLICT (number) DO NOTHING", [A]);
        let prompts = [];
        fakeAnswer = (task, input) => { prompts.push(String(input)); return '• কাস্টমার ইলিশের দাম জানতে চেয়েছেন'; };

        let info = (await operator.get(`/api/conversations/${A}/ai/summary`).expect(200)).body;
        expect(info.summary).toBeNull();
        expect(info.newMessages).toBeGreaterThan(0);

        const first = (await operator.post(`/api/conversations/${A}/ai/summary`).send({}).expect(200)).body;
        expect(first).toMatchObject({ summary: '• কাস্টমার ইলিশের দাম জানতে চেয়েছেন', cached: false });
        expect(prompts).toHaveLength(1);
        // the auto-reply's long memory is the same summary
        const mem = (await testQuery('SELECT ai_memory_summary FROM customers WHERE number = $1', [A])).rows[0];
        expect(mem.ai_memory_summary).toBe(first.summary);

        // nothing new -> no AI call
        const again = (await operator.post(`/api/conversations/${A}/ai/summary`).send({}).expect(200)).body;
        expect(again.cached).toBe(true);
        expect(prompts).toHaveLength(1);
        info = (await operator.get(`/api/conversations/${A}/ai/summary`).expect(200)).body;
        expect(info).toMatchObject({ summary: first.summary, newMessages: 0 });

        // one new message -> the update reads only that message plus the previous summary
        await testQuery("INSERT INTO messages (number, text, type, status, timestamp) VALUES ($1, 'দুই কেজি দিন', 'received', 'received', NOW() + interval '1 second')", [A]);
        expect((await operator.get(`/api/conversations/${A}/ai/summary`).expect(200)).body.newMessages).toBe(1);
        fakeAnswer = (task, input) => { prompts.push(String(input)); return '• দুই কেজি ইলিশ চান'; };
        const upd = (await operator.post(`/api/conversations/${A}/ai/summary`).send({}).expect(200)).body;
        expect(upd).toMatchObject({ summary: '• দুই কেজি ইলিশ চান', cached: false });
        expect(prompts[1]).toContain('PREVIOUS SUMMARY');
        expect(prompts[1]).toContain('Customer: দুই কেজি দিন');
        expect(prompts[1]).not.toContain('ইলিশের দাম কত?');

        // force = rewrite from the chat
        const forced = (await operator.post(`/api/conversations/${A}/ai/summary`).send({ force: true }).expect(200)).body;
        expect(forced.cached).toBe(false);
        expect(prompts[2]).not.toContain('PREVIOUS SUMMARY');
    });

    test('automation refreshes the summary every 10 new messages, not on every message', async () => {
        const chatAi = require('../../core/messaging/chat-ai');
        let calls = 0;
        fakeAnswer = () => { calls += 1; return '• auto'; };
        await testQuery("UPDATE conversations SET ai_summary = 'old', ai_summary_at = NOW() + interval '5 seconds' WHERE chat_key = $1", [A]);
        for (let i = 0; i < 9; i += 1) {
            await testQuery("INSERT INTO messages (number, text, type, status, timestamp) VALUES ($1, $2, 'received', 'received', NOW() + interval '10 seconds')", [A, `m${i}`]);
        }
        expect(await chatAi.autoSummarizeIfDue(A)).toBeNull();
        expect(calls).toBe(0);
        await testQuery("INSERT INTO messages (number, text, type, status, timestamp) VALUES ($1, 'm9', 'received', 'received', NOW() + interval '10 seconds')", [A]);
        let notified = null;
        const out = await chatAi.autoSummarizeIfDue(A, (o) => { notified = o; });
        expect(out).toMatchObject({ summary: '• auto', cached: false });
        expect(notified).toBeTruthy();
        expect(calls).toBe(1);
    });

    test('voice note -> text is stored once and pushed to the chat', async () => {
        const file = path.join(UPLOADS_DIR, `p23-voice-${Date.now()}.ogg`);
        fs.writeFileSync(file, Buffer.from('OggS-fake-audio'));
        createdFiles.push(file);
        const id = await msg(A, '', 'received', { mediaPath: `/uploads/${path.basename(file)}`, mediaType: 'audio/ogg; codecs=opus' });
        let calls = 0;
        fakeAnswer = (task, input) => {
            calls += 1;
            expect(input[0].inlineData.mimeType).toBe('audio/ogg');
            return 'আমাকে দুই কেজি ইলিশ দিবেন';
        };
        const live = collect(operatorSocket, 'message_transcribed');
        const res = await operator.post(`/api/messages/${id}/transcribe`).send({}).expect(200);
        expect(res.body).toMatchObject({ transcript: 'আমাকে দুই কেজি ইলিশ দিবেন', cached: false });
        expect(await waitFor(() => live.find((t) => t.id === id))).toBeTruthy();
        const again = await operator.post(`/api/messages/${id}/transcribe`).send({}).expect(200);
        expect(again.body.cached).toBe(true);
        expect(calls).toBe(1);

        const textId = await msg(A, 'just text');
        await operator.post(`/api/messages/${textId}/transcribe`).send({}).expect(400);
    });

    test('order draft from the chat uses catalog prices and needs orders.create', async () => {
        await testQuery(
            'INSERT INTO intelligent_product_catalog (name, price, stock_quantity, variants) VALUES ($1, $2, $3, $4)',
            ['P23 Zetafish Royal', 1200, 50, JSON.stringify([])]
        );
        // a name no other suite's catalog rows resemble (suites run in varying order and share the test DB)
        fakeAnswer = () => JSON.stringify({ items: [{ name: 'Zetafish Royal', qty: 2, unit: 'kg', price: 1 }], address: 'Mirpur 10', name: 'Rahim' });
        const res = await operator.post(`/api/conversations/${A}/ai/order-draft`).send({}).expect(200);
        expect(res.body.order.status).toBe('ai_draft');
        expect(res.body.unmatched).toEqual([]);
        const again = await operator.post(`/api/conversations/${A}/ai/order-draft`).send({}).expect(200);
        expect(again.body.replayed).toBe(true);
        expect(again.body.order.id).toBe(res.body.order.id);

        fakeAnswer = () => '{"items":[]}';
        await msg(A, 'thanks');
        await operator.post(`/api/conversations/${A}/ai/order-draft`).send({}).expect(422);
        await accountant.post(`/api/conversations/${A}/ai/order-draft`).send({}).expect(403);
    });
});
