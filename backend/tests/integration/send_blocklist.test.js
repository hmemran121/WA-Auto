/**
 * Send blocklist (2026-12-03): opt-outs and numbers that are not on WhatsApp are skipped by campaigns.
 *  - repository: add / isBlocked / no downgrade / 60-day expiry for not_on_whatsapp / list / remove
 *  - incoming STOP: blocklisted, one confirmation queued (not twice), the caller skips the AI reply
 *  - API: list, manual add, remove, permissions
 *  - both campaign engines: blocklisted numbers are never sent; a "not on WhatsApp" answer is skipped,
 *    remembered, not retried
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const blocklist = require('../../core/repositories/send-blocklist');
const { handleIncomingOptOut, CONFIRMATION } = require('../../core/messaging/opt-out');
const CampaignService = require('../../campaign-service');
const scheduler = require('../../scheduler');
const schedulerBus = require('../../schedulerBus');
const sendGuard = require('../../core/messaging/send-guard');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

jest.mock('../../utils/windowHelper', () => ({
    getWindowStatus: jest.fn().mockReturnValue({ isOpen: true, msUntilOpen: 0 }),
}));

const P = (n) => `88017990000${String(n).padStart(2, '0')}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const cleanup = async () => {
    await testQuery("DELETE FROM send_blocklist WHERE phone LIKE '88017990000%'");
    await testQuery("DELETE FROM outgoing_queue WHERE chat_id LIKE '88017990000%'");
};
beforeAll(cleanup);
afterAll(cleanup);
afterEach(() => {
    schedulerBus.removeAllListeners('scheduler_msg_sent');
    schedulerBus.removeAllListeners('scheduler_msg_error');
});

describe('repository', () => {
    test('add, isBlocked, list, counts, remove', async () => {
        expect(await blocklist.isBlocked(P(1))).toBeNull();
        const row = await blocklist.add(`+${P(1)}`, 'opt_out', 'STOP');
        expect(row).toMatchObject({ phone: P(1), reason: 'opt_out', note: 'STOP' });
        expect(await blocklist.isBlocked(P(1))).toEqual({ reason: 'opt_out' });
        const items = await blocklist.list({ reason: 'opt_out' });
        expect(items.map((r) => r.phone)).toContain(P(1));
        expect((await blocklist.counts()).opt_out).toBeGreaterThanOrEqual(1);
        expect(await blocklist.remove(P(1))).toBe(true);
        expect(await blocklist.remove(P(1))).toBe(false);
        expect(await blocklist.isBlocked(P(1))).toBeNull();
        await expect(blocklist.add(P(1), 'whatever')).rejects.toThrow(/Unknown blocklist reason/);
        expect(await blocklist.add('', 'manual')).toBeNull();
    });

    test('an opt-out is never downgraded to not_on_whatsapp', async () => {
        await blocklist.add(P(2), 'opt_out', 'STOP');
        const row = await blocklist.add(P(2), 'not_on_whatsapp');
        expect(row).toMatchObject({ reason: 'opt_out', note: 'STOP' });
        // ...but a later opt-out replaces not_on_whatsapp
        await blocklist.add(P(3), 'not_on_whatsapp');
        expect(await blocklist.add(P(3), 'opt_out', 'stop')).toMatchObject({ reason: 'opt_out' });
    });

    test('not_on_whatsapp blocks for 60 days only; opt_out forever', async () => {
        await blocklist.add(P(4), 'not_on_whatsapp');
        await blocklist.add(P(5), 'opt_out');
        expect(await blocklist.isBlocked(P(4))).toEqual({ reason: 'not_on_whatsapp' });
        await testQuery("UPDATE send_blocklist SET updated_at = now() - interval '61 days' WHERE phone = ANY($1)", [[P(4), P(5)]]);
        expect(await blocklist.isBlocked(P(4))).toBeNull();
        expect(await blocklist.isBlocked(P(5))).toEqual({ reason: 'opt_out' });
    });
});

describe('incoming STOP', () => {
    test('blocklists the number, queues one confirmation, and says so to the caller', async () => {
        const io = { emit: jest.fn() };
        expect(await handleIncomingOptOut({ db, io }, { cleanFrom: P(10), text: 'আর মেসেজ দিবেন না' })).toBe(true);
        expect(await blocklist.isBlocked(P(10))).toEqual({ reason: 'opt_out' });
        expect(io.emit).toHaveBeenCalledWith('contact_opted_out', expect.objectContaining({ number: P(10) }));
        // a second STOP: still handled, no second confirmation
        expect(await handleIncomingOptOut({ db, io }, { cleanFrom: P(10), text: 'STOP' })).toBe(true);
        const queued = await q('SELECT text FROM outgoing_queue WHERE chat_id = $1', [`${P(10)}@c.us`]);
        expect(queued).toEqual([{ text: CONFIRMATION }]);
    });

    test('an ordinary message is not an opt-out', async () => {
        expect(await handleIncomingOptOut({ db, io: null }, { cleanFrom: P(11), text: 'না, ২ কেজি লাগবে' })).toBe(false);
        expect(await blocklist.isBlocked(P(11))).toBeNull();
    });
});

describe('API', () => {
    test('list, manual add, remove', async () => {
        const api = await authedRequest(app, 'superadmin');
        const added = await api.post('/api/send-blocklist').send({ phone: '01799000020' }).expect(200);
        expect(added.body.item).toMatchObject({ phone: P(20), reason: 'manual', note: expect.stringMatching(/^Added by (?!staff$)\S/) }); // the user's name
        const listed = await api.get('/api/send-blocklist?reason=manual').expect(200);
        expect(listed.body.items.map((r) => r.phone)).toContain(P(20));
        expect(listed.body.counts.manual).toBeGreaterThanOrEqual(1);
        await api.delete(`/api/send-blocklist/${P(20)}`).expect(200);
        await api.delete(`/api/send-blocklist/${P(20)}`).expect(404);
        await api.post('/api/send-blocklist').send({ phone: '' }).expect(400);
    });
});

// ── Campaign engines ───────────────────────────────────────────────────────────────────────────
const settings = {
    enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false',
    scheduler_delay_min_ms: '5', scheduler_delay_max_ms: '10',
};
const makeDb = () => ({
    getAllSettings: jest.fn().mockResolvedValue(settings),
    isDailyLimitReached: jest.fn().mockResolvedValue({ reached: false, sent: 0, limit: 1000 }),
    saveActiveExecution: jest.fn().mockResolvedValue({}),
    removeActiveExecution: jest.fn().mockResolvedValue({}),
    updateActiveExecutionProgress: jest.fn().mockResolvedValue({}),
    markActiveExecutionInFlight: jest.fn().mockResolvedValue({}),
    updateScheduledCampaignStatus: jest.fn().mockResolvedValue({}),
    toggleScheduledCampaignPause: jest.fn().mockResolvedValue({}),
    getCampaignMessages: jest.fn().mockResolvedValue([]),
    getActiveExecutions: jest.fn().mockResolvedValue([]),
    isNumberBlocked: db.isNumberBlocked,
    addToSendBlocklist: db.addToSendBlocklist,
});
// Worker stand-in: P(32) is not on WhatsApp, everyone else gets a confirmation
const fakeWorkerIo = () => ({
    to: jest.fn().mockReturnThis(),
    emit: jest.fn((event, data) => {
        if (event !== 'service_send_message' || !data.reqId) return;
        setImmediate(() => {
            if (data.to === P(32)) schedulerBus.emit('scheduler_msg_error', { reqId: data.reqId, error: 'Number is not on WhatsApp', notOnWhatsApp: true });
            else schedulerBus.emit('scheduler_msg_sent', { reqId: data.reqId });
        });
    }),
});
const sentTo = (io) => io.emit.mock.calls.filter(([e]) => e === 'service_send_message').map(([, d]) => d.to);
const updates = (io) => io.emit.mock.calls.filter(([e]) => e === 'process_update').map(([, d]) => d.message || '');
const targets = [P(30), P(31), P(32), P(33)].map((phone, i) => ({ phone, name: `C${i}` }));

describe('campaigns skip blocklisted and not-on-WhatsApp numbers', () => {
    beforeEach(async () => {
        sendGuard.setWhatsAppStateProvider(null); // server.js installs the real (disconnected) state
        await testQuery('DELETE FROM send_blocklist WHERE phone = ANY($1)', [[P(30), P(31), P(32), P(33)]]);
        await blocklist.add(P(31), 'opt_out', 'STOP');
    });

    test('instant campaign', async () => {
        const io = fakeWorkerIo();
        const mdb = makeDb();
        const service = new CampaignService(io, mdb, new Map(), new Map());
        await service.runInstantCampaign('bl-1', { targets, text: 'hello', delayMin: 5, delayMax: 10 });

        expect(sentTo(io)).toEqual([P(30), P(32), P(33)]); // P(31) opted out: never sent
        expect(await blocklist.isBlocked(P(32))).toEqual({ reason: 'not_on_whatsapp' });
        expect(updates(io).filter((m) => m.startsWith('⏭ Skipped'))).toHaveLength(2);
        const end = io.emit.mock.calls.find(([e]) => e === 'process_end')[1];
        expect(end.message).toMatch(/2 messages sent\. 2 skipped/);
        expect(mdb.updateActiveExecutionProgress).toHaveBeenCalledWith('bl-1', 4, 'running');

        // next campaign: P(32) is now skipped without asking WhatsApp
        const io2 = fakeWorkerIo();
        await new CampaignService(io2, makeDb(), new Map(), new Map())
            .runInstantCampaign('bl-2', { targets, text: 'hello', delayMin: 5, delayMax: 10 });
        expect(sentTo(io2)).toEqual([P(30), P(33)]);
    });

    test('scheduled campaign: no retry for a number that is not on WhatsApp', async () => {
        const io = fakeWorkerIo();
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
            const p = scheduler.runCampaign(io, { id: 9201, message: 'hi', _recoveredTargets: targets }, makeDb());
            for (let k = 0; k < 20; k++) await jest.advanceTimersByTimeAsync(1000);
            await p;
            await jest.advanceTimersByTimeAsync(6 * 60 * 1000); // past the 5-minute retry
        } finally {
            jest.clearAllTimers();
            jest.useRealTimers();
            scheduler.clearCampaignState(String(9201));
        }
        expect(sentTo(io)).toEqual([P(30), P(32), P(33)]);
        expect(updates(io).some((m) => /Retry scheduled/i.test(m))).toBe(false);
        expect(updates(io).filter((m) => m.startsWith('⏭ Skipped'))).toHaveLength(2);
        expect(await blocklist.isBlocked(P(32))).toEqual({ reason: 'not_on_whatsapp' });
        const end = io.emit.mock.calls.find(([e]) => e === 'process_end')[1];
        expect(end).toMatchObject({ sent: 2, failed: 0, skipped: 2 });
    });
});
