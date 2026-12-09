/**
 * B-5.3 (tests first): hub handlers that move out of server.js in B-5.4, pinned on today's code over
 * real socket connections: the scheduler relay of service_message_result, contact sync results,
 * history results, execution delays, restart-service, the direct chat inspector and the process relays.
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const schedulerBus = require('../../schedulerBus');
const scheduler = require('../../scheduler');
const hubState = require('../../socket/hub-state');

const { httpServer, io } = app;
const SENT_TO = '8801799000331';
const SYNC_A = '8801799000332';
const SYNC_B = '8801799000333';
const HIST = '8801799000334';
const NUMBERS = [SENT_TO, SYNC_A, SYNC_B, HIST];

let url;
let worker;
let manager;
let operator;
let superadmin;
const sockets = [];

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Resolves with the payload if `event` arrives on `emitter` within `ms` (and matches), else null. */
const next = (emitter, event, ms = 1500, predicate = () => true) => new Promise((resolve) => {
    const timer = setTimeout(() => { emitter.off(event, on); resolve(null); }, ms);
    function on(payload) {
        if (!predicate(payload)) return;
        clearTimeout(timer);
        emitter.off(event, on);
        resolve(payload);
    }
    emitter.on(event, on);
});

/** Collects every `event` on `socket` for `ms`. */
const collect = async (socket, event, ms) => {
    const got = [];
    const on = (p) => got.push(p);
    socket.on(event, on);
    await sleep(ms);
    socket.off(event, on);
    return got;
};

const cleanup = async () => {
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [NUMBERS]);
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [NUMBERS]);
};

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await cleanup();
    worker = await open({ serviceToken: getServiceToken() });
    worker.emit('service_status_update', { state: 'ready' });
    manager = await open({ token: await tokenFor('manager') });
    operator = await open({ token: await tokenFor('operator') });
    superadmin = await open({ token: await tokenFor('superadmin') });
    await sleep(200);
});

afterAll(async () => {
    await cleanup();
    sockets.forEach((s) => s.close());
    await new Promise((done) => io.close(() => done()));
});

describe('service_message_result: scheduler relay (second handler) next to the storage handler', () => {
    test('a scheduler-tracked success reaches schedulerBus as scheduler_msg_sent, and the row is stored', async () => {
        const sent = next(schedulerBus, 'scheduler_msg_sent', 1500, (p) => p && p.reqId === 'req-ok');
        worker.emit('service_message_result', {
            success: true, whatsappId: 'true_hub_relay_ok',
            originalData: { to: SENT_TO, text: 'scheduled hello', schedulerTracked: true, reqId: 'req-ok' },
        });
        expect(await sent).toEqual({ reqId: 'req-ok' });
        await sleep(300);
        const rows = (await testQuery('SELECT whatsapp_id FROM messages WHERE number = $1', [SENT_TO])).rows;
        expect(rows.map((r) => r.whatsapp_id)).toContain('true_hub_relay_ok');
    });

    test('a scheduler-tracked failure reaches schedulerBus as scheduler_msg_error with the error', async () => {
        const failed = next(schedulerBus, 'scheduler_msg_error', 1500, (p) => p && p.reqId === 'req-bad');
        worker.emit('service_message_result', {
            success: false, error: 'number not on WhatsApp',
            originalData: { to: SENT_TO, text: 'x', schedulerTracked: true, reqId: 'req-bad' },
        });
        expect(await failed).toEqual({ reqId: 'req-bad', error: 'number not on WhatsApp' });
    });

    test('a failure without an error text is reported as "Send failed"', async () => {
        const failed = next(schedulerBus, 'scheduler_msg_error', 1500, (p) => p && p.reqId === 'req-noerr');
        worker.emit('service_message_result', { success: false, originalData: { to: SENT_TO, schedulerTracked: true, reqId: 'req-noerr' } });
        expect(await failed).toEqual({ reqId: 'req-noerr', error: 'Send failed' });
    });

    test('results that are not scheduler-tracked never reach schedulerBus', async () => {
        const any = next(schedulerBus, 'scheduler_msg_sent', 500, (p) => p && p.reqId === 'req-untracked');
        worker.emit('service_message_result', {
            success: true, whatsappId: 'true_hub_relay_untracked',
            originalData: { to: SENT_TO, text: 'manual', reqId: 'req-untracked' },
        });
        expect(await any).toBeNull();
    });

    test('scheduler_msg_sent / scheduler_msg_error from the worker are forwarded to schedulerBus', async () => {
        const sent = next(schedulerBus, 'scheduler_msg_sent', 1500, (p) => p && p.reqId === 'direct-1');
        const err = next(schedulerBus, 'scheduler_msg_error', 1500, (p) => p && p.reqId === 'direct-2');
        worker.emit('scheduler_msg_sent', { reqId: 'direct-1' });
        worker.emit('scheduler_msg_error', { reqId: 'direct-2', error: 'x' });
        expect(await sent).toEqual({ reqId: 'direct-1' });
        expect(await err).toEqual({ reqId: 'direct-2', error: 'x' });
    });
});

describe('service_contacts_sync_result', () => {
    test('success: contacts are saved and browsers see start, progress, sync_status and end', async () => {
        const starts = collect(operator, 'process_start', 1200);
        const updates = collect(operator, 'process_update', 1200);
        const status = next(operator, 'sync_status', 1500);
        const end = next(operator, 'process_end', 1500, (p) => p && p.status === 'completed');
        worker.emit('service_contacts_sync_result', {
            success: true,
            contacts: [{ name: 'Sync A', number: SYNC_A }, { name: 'Sync B', number: SYNC_B }],
        });
        expect(await status).toEqual({ type: 'contacts', success: true, count: 2 });
        expect((await end).message).toMatch(/synced and saved 2 contacts/);
        expect((await starts)).toEqual([expect.objectContaining({ title: 'Syncing Contacts', total: 4 })]);
        expect((await updates).map((u) => u.current)).toEqual([3, 4]);
        const saved = (await testQuery('SELECT number FROM customers WHERE number = ANY($1)', [[SYNC_A, SYNC_B]])).rows;
        expect(saved).toHaveLength(2);
    });

    test('failure: browsers get a failed process_end with the error', async () => {
        const end = next(operator, 'process_end', 1500, (p) => p && p.status === 'failed');
        worker.emit('service_contacts_sync_result', { success: false, error: 'boom' });
        expect(await end).toEqual({ status: 'failed', message: 'Sync failed: boom' });
    });
});

describe('service_history_result', () => {
    test('failure is reported to the chat as history_error', async () => {
        const err = next(operator, 'history_error', 1500);
        worker.emit('service_history_result', { success: false, chatId: `${HIST}@c.us`, error: 'chat not found' });
        expect(await err).toEqual({ chatId: HIST, error: 'chat not found' });
    });

    test('direct chat: messages are stored and history_loaded carries them with ack and phone', async () => {
        const loaded = next(operator, 'history_loaded', 2000, (p) => p && p.chatId === HIST);
        const now = Math.floor(Date.now() / 1000);
        worker.emit('service_history_result', {
            success: true, chatId: `${HIST}@c.us`,
            messages: [
                { whatsappId: 'false_hub_hist_1', text: 'hello', timestamp: now - 60, fromMe: false },
                { whatsappId: 'true_hub_hist_2', text: 'hi back', timestamp: now - 30, fromMe: true, status: 'delivered' },
                { whatsappId: 'false_hub_hist_empty', text: '', timestamp: now - 10, fromMe: false }, // nothing to store
            ],
        });
        const data = await loaded;
        expect(data.rawChatId).toBe(`${HIST}@c.us`);
        expect(data.hasOlderOnPhone).toBe(false);
        expect(data.messages.map((m) => [m.whatsappId, m.type || null, m.ack, m.phone])).toEqual([
            ['false_hub_hist_1', null, 3, HIST],
            ['true_hub_hist_2', null, 2, HIST],
        ]);
        const rows = (await testQuery('SELECT whatsapp_id FROM messages WHERE number = $1 ORDER BY whatsapp_id', [HIST])).rows;
        expect(rows.map((r) => r.whatsapp_id)).toEqual(['false_hub_hist_1', 'true_hub_hist_2']);
    });

    test('F10: a message from WhatsApp\'s own chat (0@c.us) in a history answer is neither stored nor shown', async () => {
        const loaded = next(operator, 'history_loaded', 2000, (p) => p && p.chatId === HIST);
        const now = Math.floor(Date.now() / 1000);
        worker.emit('service_history_result', {
            success: true, chatId: `${HIST}@c.us`,
            messages: [
                { whatsappId: 'false_0@c.us_1808326377164858-1_0@c.us', text: 'Create a holiday ad to discover new customers', timestamp: now - 20, fromMe: false },
                { whatsappId: 'false_status@broadcast_F10STATUS', text: 'a status update', timestamp: now - 15, fromMe: false },
                { whatsappId: `false_${HIST}@c.us_F10REAL`, text: 'real customer message', timestamp: now - 10, fromMe: false },
            ],
        });
        const data = await loaded;
        expect(data.messages.map((m) => m.whatsappId)).toEqual([`false_${HIST}@c.us_F10REAL`]);
        const rows = (await testQuery(
            "SELECT whatsapp_id FROM messages WHERE number = $1 AND whatsapp_id NOT LIKE '%hub_hist%' ORDER BY whatsapp_id", [HIST],
        )).rows;
        expect(rows.map((r) => r.whatsapp_id)).toEqual([`false_${HIST}@c.us_F10REAL`]);
    });
});

describe('browser commands relayed to the worker', () => {
    test('update_execution_delays changes a running campaign delays, never under the 5 s floor', async () => {
        scheduler.setCampaignPaused('hub-delay-1', true);
        scheduler.setCampaignPaused('hub-delay-1', false);
        const ack = await new Promise((resolve) => superadmin.emit('update_execution_delays', { campaignId: 'hub-delay-1', delayMinMs: 1500, delayMaxMs: 4500 }, resolve));
        expect(ack).toEqual({ ok: true, delayMinMs: 5000, delayMaxMs: 6000 });
        expect(scheduler.getActiveExecutionState()).toMatchObject({ id: 'hub-delay-1', delayMinMs: 5000, delayMaxMs: 6000 });
        scheduler.clearCampaignState('hub-delay-1');
    });

    test('update_execution_delays with a speed factor; unknown campaigns are refused', async () => {
        const refused = await new Promise((resolve) => superadmin.emit('update_execution_delays', { campaignId: 'hub-none', speed: 2 }, resolve));
        expect(refused).toMatchObject({ ok: false });
        scheduler.setCampaignPaused('hub-speed-1', true);
        scheduler.setCampaignPaused('hub-speed-1', false);
        scheduler.updateCampaignDelay('hub-speed-1', 20000, 30000);
        const changed = next(manager, 'execution_speed_changed', 1500);
        const ack = await new Promise((resolve) => superadmin.emit('update_execution_delays', { campaignId: 'hub-speed-1', speed: 2 }, resolve));
        expect(ack).toEqual({ ok: true, speed: 2, delayMinMs: 10000, delayMaxMs: 15000 });
        expect(await changed).toMatchObject({ campaignId: 'hub-speed-1', speed: 2 });
        scheduler.clearCampaignState('hub-speed-1');
    });

    test('update_campaign_content for a scheduled run reaches the scheduler, not the instant engine', async () => {
        scheduler.setCampaignPaused('9990001', true);
        scheduler.setCampaignPaused('9990001', false);
        const empty = await new Promise((resolve) => superadmin.emit('update_campaign_content', { id: '9990001', campaignId: 9990001, source: 'scheduled_campaign', text: ' ' }, resolve));
        expect(empty).toMatchObject({ ok: false });
        const updated = next(manager, 'campaign_content_updated', 1500);
        const ack = await new Promise((resolve) => superadmin.emit('update_campaign_content', { id: '9990001', campaignId: 9990001, source: 'scheduled_campaign', text: 'Live text' }, resolve));
        expect(ack).toEqual({ ok: true });
        expect(await updated).toMatchObject({ campaignId: 9990001, text: 'Live text' });
        expect(scheduler.getActiveExecutionState()).toMatchObject({ id: '9990001', textOverride: 'Live text' });
        scheduler.clearCampaignState('9990001');
    });

    test('restart-service with clearSession forgets the account and asks the worker to restart', async () => {
        hubState.state.waStatus.accountInfo = { name: 'Old account' };
        const restart = next(worker, 'service_restart', 1500);
        manager.emit('restart-service', { clearSession: true });
        expect(await restart).toEqual({ clearSession: true });
        expect(hubState.state.waStatus.accountInfo).toBeNull();
    });

    test('restart-service without clearSession keeps the account', async () => {
        hubState.state.waStatus.accountInfo = { name: 'Kept account' };
        const restart = next(worker, 'service_restart', 1500);
        manager.emit('restart-service', { clearSession: false });
        expect(await restart).toEqual({ clearSession: false });
        expect(hubState.state.waStatus.accountInfo).toEqual({ name: 'Kept account' });
    });

    test('wa-logout relays to the worker and forgets the account', async () => {
        hubState.state.waStatus.accountInfo = { name: 'Old account' };
        const logout = next(worker, 'service_wa_logout', 1500);
        manager.emit('wa-logout');
        expect(await logout).toEqual({});
        expect(hubState.state.waStatus.accountInfo).toBeNull();
        expect(hubState.state.waStatus.state).toBe('initial');
    });

    test('direct_inspect_chat: superadmin only; the result goes back to superadmins only', async () => {
        const blocked = next(worker, 'service_direct_inspect_chat', 500, (p) => p && p.chatId === 'op-try');
        operator.emit('direct_inspect_chat', { chatId: 'op-try' });
        expect(await blocked).toBeNull();

        const relayed = next(worker, 'service_direct_inspect_chat', 1500, (p) => p && p.chatId === 'sa-try');
        superadmin.emit('direct_inspect_chat', { chatId: 'sa-try' });
        expect(await relayed).toEqual({ chatId: 'sa-try' });

        const toAdmin = next(superadmin, 'direct_inspect_chat_result', 1500);
        const toOperator = next(operator, 'direct_inspect_chat_result', 600);
        worker.emit('service_direct_inspect_chat_result', { chatId: 'sa-try', dump: 'ok' });
        expect(await toAdmin).toEqual({ chatId: 'sa-try', dump: 'ok' });
        expect(await toOperator).toBeNull();
    });
});

describe('service_new_message -> AI auto-reply (B-5.5 wiring, fake model)', () => {
    test('with AI on, an incoming direct message is answered through the outbox', async () => {
        const db = require('../../db');
        const aiService = require('../../ai-service');
        const vectorService = require('../../vector-service');
        const spies = [
            jest.spyOn(db, 'getBusinessProfile').mockResolvedValue({ ai_auto_reply_enabled: 'true', company_name: 'Test Shop' }),
            jest.spyOn(db, 'getCustomerAIStatus').mockResolvedValue({ ai_paused: 0 }),
            jest.spyOn(db, 'getCachedAIResponse').mockResolvedValue(null),
            jest.spyOn(vectorService, 'generateEmbedding').mockResolvedValue(null),
            jest.spyOn(vectorService, 'getSemanticCachedResponse').mockResolvedValue(null),
            jest.spyOn(vectorService, 'getUnifiedContextWithEmb').mockResolvedValue('ctx'),
            jest.spyOn(vectorService, 'setSemanticCachedResponse').mockResolvedValue(),
            jest.spyOn(aiService, 'generateAutoReply').mockResolvedValue({ reply: 'fake model reply', handover: false, action: null }),
        ];
        const queued = new Promise((resolve) => {
            spies.push(jest.spyOn(db, 'addOutgoingQueue').mockImplementation(async (chatId, text) => { resolve({ chatId, text }); }));
        });
        try {
            worker.emit('service_new_message', { from: `${SENT_TO}@c.us`, text: 'hello shop', whatsappId: 'false_hub_ai_in_1', notifyName: 'AI Test' });
            const out = await Promise.race([queued, sleep(6000).then(() => null)]);
            expect(out).toEqual({ chatId: `${SENT_TO}@c.us`, text: 'fake model reply' });
            expect(aiService.generateAutoReply).toHaveBeenCalledWith(expect.objectContaining({ userMessage: 'hello shop', businessName: 'Test Shop' }));
        } finally {
            spies.forEach((s) => s.mockRestore());
        }
    });
});

describe('process relays from the worker', () => {
    test('process_start / process_update / process_end / scheduled_campaign_update reach browsers', async () => {
        const got = Promise.all([
            next(operator, 'process_start', 1500, (p) => p && p.id === 'w-1'),
            next(operator, 'process_update', 1500, (p) => p && p.message === 'w-1 step'),
            next(operator, 'process_end', 1500, (p) => p && p.message === 'w-1 done'),
            next(operator, 'scheduled_campaign_update', 1500, (p) => p && p.id === 'sc-1'),
        ]);
        worker.emit('process_start', { id: 'w-1', title: 'Worker job', total: 1 });
        worker.emit('process_update', { message: 'w-1 step', current: 1 });
        worker.emit('process_end', { status: 'completed', message: 'w-1 done' });
        worker.emit('scheduled_campaign_update', { id: 'sc-1', status: 'running' });
        expect((await got).every(Boolean)).toBe(true);
    });

    test('a browser cannot fake a process event', async () => {
        const fake = next(operator, 'process_start', 600, (p) => p && p.id === 'fake');
        superadmin.emit('process_start', { id: 'fake', title: 'spoof' });
        expect(await fake).toBeNull();
    });
});
