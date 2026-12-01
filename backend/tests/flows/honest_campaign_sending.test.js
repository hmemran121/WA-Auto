/**
 * Phase A-7 / C-12: honest campaign sending.
 *  - silence from WhatsApp is UNCONFIRMED (never "sent"), never retried, and pauses the campaign
 *  - no sending while WhatsApp is not ready
 *  - crash safety: in-flight marker, recovery skips the in-flight recipient, pause keeps progress
 */
'use strict';

const CampaignService = require('../../campaign-service');
const scheduler = require('../../scheduler');
const schedulerBus = require('../../schedulerBus');
const sendGuard = require('../../core/messaging/send-guard');
const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

jest.mock('../../utils/windowHelper', () => ({
    getWindowStatus: jest.fn().mockReturnValue({ isOpen: true, msUntilOpen: 0 }),
}));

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
});

const targets = (n) => Array.from({ length: n }, (_, i) => ({ phone: `88017000000${String(i).padStart(2, '0')}`, name: `T${i}` }));
const sends = (io) => io.emit.mock.calls.filter(([e]) => e === 'service_send_message');
const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (fn()) return true; await new Promise((r) => setTimeout(r, 10)); }
    return false;
};

afterEach(() => {
    sendGuard.setWhatsAppStateProvider(null);
    schedulerBus.removeAllListeners('scheduler_msg_sent');
    schedulerBus.removeAllListeners('scheduler_msg_error');
});

describe('send-guard rules', () => {
    test('3 unconfirmed in a row -> pause; confirmed or failed sends reset/don\'t count', () => {
        const t = sendGuard.createUnconfirmedTracker();
        expect(t.record('unconfirmed').shouldPause).toBe(false);
        expect(t.record('unconfirmed').shouldPause).toBe(false);
        expect(t.record('confirmed').shouldPause).toBe(false); // streak broken
        expect(t.record('failed').shouldPause).toBe(false);
        t.record('unconfirmed'); t.record('unconfirmed');
        expect(t.record('unconfirmed').shouldPause).toBe(true);
    });

    test('> 20% unconfirmed over the last 20 -> pause, even without a streak', () => {
        const t = sendGuard.createUnconfirmedTracker();
        let paused = false;
        for (let i = 0; i < 20; i++) paused = t.record(i % 4 === 0 ? 'unconfirmed' : 'confirmed').shouldPause || paused; // 25%
        expect(paused).toBe(true);
    });

    test('media gets a longer confirmation timeout than text', () => {
        expect(sendGuard.ackTimeoutFor({ text: 'hi' })).toBe(sendGuard.TEXT_TIMEOUT_MS);
        expect(sendGuard.ackTimeoutFor({ attachments: [{ url: '/uploads/a.jpg' }] })).toBe(sendGuard.MEDIA_TIMEOUT_MS);
        expect(sendGuard.MEDIA_TIMEOUT_MS).toBeGreaterThan(sendGuard.TEXT_TIMEOUT_MS);
    });

    test('recovery start index skips a recipient that was in flight', () => {
        expect(sendGuard.recoveryStartIndex({ current_index: 4, in_flight_index: null })).toBe(4);
        expect(sendGuard.recoveryStartIndex({ current_index: 4, in_flight_index: 4 })).toBe(5);
        expect(sendGuard.recoveryStartIndex({ current_index: null, in_flight_index: null })).toBe(0);
    });

    test('WhatsApp readiness follows the provider', () => {
        expect(sendGuard.isWhatsAppReady()).toBe(true); // no provider (tests)
        sendGuard.setWhatsAppStateProvider(() => 'qr');
        expect(sendGuard.isWhatsAppReady()).toBe(false);
        sendGuard.setWhatsAppStateProvider(() => 'ready');
        expect(sendGuard.isWhatsAppReady()).toBe(true);
    });
});

describe('instant campaigns (campaign-service)', () => {
    test('a silent WhatsApp: sends are unconfirmed (not sent) and the campaign pauses after 3', async () => {
        const io = { emit: jest.fn() }; // worker never acknowledges
        const paused = new Map();
        const cancelled = new Map();
        const mdb = makeDb();
        const service = new CampaignService(io, mdb, cancelled, paused);

        const run = service.runInstantCampaign('silent-1', { targets: targets(6), text: 'hello', delayMin: 5, delayMax: 10 });
        expect(await waitFor(() => paused.has('silent-1'))).toBe(true);

        expect(sends(io)).toHaveLength(3);
        expect(io.emit).toHaveBeenCalledWith('anti_ban_triggered', expect.objectContaining({ campaignId: 'silent-1' }));
        const updates = io.emit.mock.calls.filter(([e, p]) => e === 'process_update' && p && p.unconfirmed);
        expect(updates.length).toBe(3);
        expect(updates[0][1].message).toMatch(/^Unconfirmed/);
        // in-flight marker set before each send
        expect(mdb.markActiveExecutionInFlight.mock.calls.map(([, i]) => i)).toEqual([0, 1, 2]);

        cancelled.set('silent-1', true);
        await run;
        expect(sends(io)).toHaveLength(3); // nothing more was sent while paused
    });

    test('WhatsApp not ready: the campaign pauses before sending anything', async () => {
        sendGuard.setWhatsAppStateProvider(() => 'qr');
        const io = { emit: jest.fn() };
        const paused = new Map();
        const cancelled = new Map();
        const service = new CampaignService(io, makeDb(), cancelled, paused);

        const run = service.runInstantCampaign('notready-1', { targets: targets(3), text: 'hello' });
        expect(await waitFor(() => paused.has('notready-1'))).toBe(true);
        expect(sends(io)).toHaveLength(0);
        expect(io.emit).toHaveBeenCalledWith('execution_state_changed', expect.objectContaining({ state: 'paused' }));

        cancelled.set('notready-1', true);
        await run;
        expect(sends(io)).toHaveLength(0);
    });
});

describe('scheduled campaigns (scheduler)', () => {
    test('an unconfirmed send is NOT retried (the 5-minute retry is only for explicit failures)', async () => {
        const io = { emit: jest.fn(), to: jest.fn().mockReturnThis() }; // silent worker
        const mdb = makeDb();
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
            const p = scheduler.runCampaign(io, { id: 9101, message: 'hi', _recoveredTargets: targets(1) }, mdb);
            await jest.advanceTimersByTimeAsync(sendGuard.TEXT_TIMEOUT_MS + 1000); // past the confirmation timeout
            await jest.advanceTimersByTimeAsync(6 * 60 * 1000); // and past the old 5-minute retry
            await p;
        } finally {
            jest.clearAllTimers();
            jest.useRealTimers();
        }

        expect(sends(io)).toHaveLength(1); // never re-sent
        const messages = io.emit.mock.calls.filter(([e]) => e === 'process_update').map(([, x]) => x.message || '');
        expect(messages.some((m) => /Retry scheduled/i.test(m))).toBe(false);
        expect(mdb.markActiveExecutionInFlight).toHaveBeenCalledWith(9101, 0);
        // progress saved after the failure -> in-flight marker cleared, no re-send after a crash
        expect(mdb.updateActiveExecutionProgress).toHaveBeenCalledWith(9101, 1, 'running');
        scheduler.clearCampaignState(String(9101));
    });

    test('an explicit failure still gets its retry', async () => {
        const io = {
            emit: jest.fn((event, data) => {
                if (event === 'service_send_message' && data.reqId) {
                    setImmediate(() => schedulerBus.emit('scheduler_msg_error', { reqId: data.reqId, error: 'not on WhatsApp' }));
                }
            }),
            to: jest.fn().mockReturnThis(),
        };
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
            const p = scheduler.runCampaign(io, { id: 9102, message: 'hi', _recoveredTargets: targets(1) }, makeDb());
            await jest.advanceTimersByTimeAsync(1000);
            await p;
            const messages = io.emit.mock.calls.filter(([e]) => e === 'process_update').map(([, x]) => x.message || '');
            expect(messages.some((m) => /Retry scheduled/i.test(m))).toBe(true);
        } finally {
            jest.clearAllTimers();
            jest.useRealTimers();
            scheduler.clearCampaignState(String(9102));
        }
    });
});

describe('progress persistence (wa_auto_test)', () => {
    const ID = 'a7-progress-test';
    afterAll(async () => { await testQuery('DELETE FROM active_executions WHERE id = $1', [ID]); });

    test('pausing keeps the saved index; saving progress clears the in-flight marker', async () => {
        await db.saveActiveExecution({ id: ID, type: 'instant', current_index: 0, total_count: 10, status: 'running', target_data: [], payload: {} });
        await db.updateActiveExecutionProgress(ID, 4, 'running');
        await db.markActiveExecutionInFlight(ID, 4);

        await db.updateActiveExecutionProgress(ID, null, 'paused'); // what the pause route does
        let row = (await testQuery('SELECT current_index, in_flight_index, status FROM active_executions WHERE id = $1', [ID])).rows[0];
        expect(row).toEqual({ current_index: 4, in_flight_index: 4, status: 'paused' }); // progress NOT erased
        expect(sendGuard.recoveryStartIndex(row)).toBe(5); // in-flight recipient skipped on recovery

        await db.updateActiveExecutionProgress(ID, 5, 'running');
        row = (await testQuery('SELECT current_index, in_flight_index FROM active_executions WHERE id = $1', [ID])).rows[0];
        expect(row).toEqual({ current_index: 5, in_flight_index: null });
    });
});
