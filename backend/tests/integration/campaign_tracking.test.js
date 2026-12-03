/**
 * Campaign tracking and fixes (Phase 1 + 2, 2026-12-03):
 *  - campaign_recipients: status only moves forward, receipts, replies within 7 days (first reply kept),
 *    STOP, funnel summary and filters
 *  - report API GET /api/campaigns/:id/recipients and the tracker's seen / replied counts
 *  - daily quota counts only campaign sends that did not fail; both engines wait for the next day
 *  - scheduled campaigns use their own delay (delaymin), else the Settings delay (not the 2000 ms column)
 *  - Smart Resend: 'failed' rows, not numbers that got the message later, names, media, delay, fail_count >= 0
 *  - campaigns keep their attachments; getDueCampaigns falls back to the template's media
 *  - the AI context leaves out failed sends
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const recipients = require('../../core/repositories/campaign-recipients');
const CampaignService = require('../../campaign-service');
const scheduler = require('../../scheduler');
const schedulerBus = require('../../schedulerBus');
const sendGuard = require('../../core/messaging/send-guard');
const { campaignAttachments } = require('../../core/messaging/campaign-media');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

jest.mock('../../utils/windowHelper', () => ({
    getWindowStatus: jest.fn().mockReturnValue({ isOpen: true, msUntilOpen: 0 }),
}));

const P = (n) => `88017980000${String(n).padStart(2, '0')}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const campaignIds = [];
const newCampaign = async (extra = {}) => {
    const { id } = await db.createScheduledCampaign({
        name: 'trk test', message: 'Hello {{name}}', type: 'scheduled', target_type: 'group', target_id: 1,
        scheduled_at: new Date().toISOString(), total_recipients: 5, ...extra,
    });
    campaignIds.push(id);
    return id;
};
const cleanup = async () => {
    await testQuery("DELETE FROM messages WHERE number LIKE '88017980000%'");
    await testQuery("DELETE FROM customers WHERE number LIKE '88017980000%'");
    await testQuery("DELETE FROM send_blocklist WHERE phone LIKE '88017980000%'");
    if (campaignIds.length) await testQuery('DELETE FROM campaigns WHERE id = ANY($1)', [campaignIds]);
};
beforeAll(cleanup);
afterAll(cleanup);
afterEach(() => {
    jest.restoreAllMocks();
    schedulerBus.removeAllListeners('scheduler_msg_sent');
    schedulerBus.removeAllListeners('scheduler_msg_error');
});

describe('campaign_recipients repository', () => {
    test('status only moves forward; a resend can turn failed into sent; skipped keeps its reason', async () => {
        const cid = await newCampaign();
        await recipients.recordOutcome({ campaignId: cid, phone: `+${P(1)}`, name: 'A', status: 'failed', error: 'timeout' });
        let row = await recipients.recordOutcome({ campaignId: cid, phone: P(1), status: 'sent', whatsappId: 'wa-1', messageId: 7 });
        expect(row).toMatchObject({ status: 'sent', error: null, whatsapp_id: 'wa-1', message_id: 7, name: 'A' });
        expect(row.sent_at).not.toBeNull();
        row = await recipients.recordOutcome({ campaignId: cid, phone: P(1), status: 'failed', error: 'late error' });
        expect(row.status).toBe('sent'); // never back to failed

        row = await recipients.recordOutcome({ campaignId: cid, phone: P(2), status: 'skipped', skipReason: 'opt_out' });
        expect(row).toMatchObject({ status: 'skipped', skip_reason: 'opt_out', sent_at: null });
        row = await recipients.recordOutcome({ campaignId: cid, phone: P(3), status: 'unconfirmed', error: 'no ack' });
        expect(row.sent_at).not.toBeNull(); // may have arrived: a reply can still be matched

        expect(await recipients.recordOutcome({ campaignId: null, phone: P(1), status: 'sent' })).toBeNull();
        await expect(recipients.recordOutcome({ campaignId: cid, phone: P(1), status: 'bogus' })).rejects.toThrow(/Unknown/);
    });

    test('receipts: delivered then read (played = read), never backwards', async () => {
        const cid = await newCampaign();
        await recipients.recordOutcome({ campaignId: cid, phone: P(4), status: 'sent', whatsappId: 'wa-4' });
        expect(await recipients.markAck('wa-4', 'delivered')).toBe(1);
        expect(await recipients.markAck('wa-4', 'played')).toBe(1);
        expect(await recipients.markAck('wa-4', 'delivered')).toBe(1);
        const [r] = await q('SELECT status, delivered_at, read_at FROM campaign_recipients WHERE campaign_id = $1 AND phone = $2', [cid, P(4)]);
        expect(r.status).toBe('read');
        expect(r.delivered_at).not.toBeNull();
        expect(r.read_at).not.toBeNull();
        expect(await recipients.markAck('wa-unknown', 'read')).toBe(0);
        expect(await recipients.markAck('wa-4', 'pending')).toBe(0);
    });

    test('a reply belongs to the newest campaign message of the last 7 days; the first reply is kept', async () => {
        const old = await newCampaign();
        const recent = await newCampaign();
        await recipients.recordOutcome({ campaignId: old, phone: P(5), status: 'sent' });
        await recipients.recordOutcome({ campaignId: recent, phone: P(5), status: 'delivered' });
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '2 days' WHERE campaign_id = $1", [old]);

        expect(await recipients.recordReply(P(5), 'দাম কত?')).toEqual({ campaign_id: recent, first: true });
        expect(await recipients.recordReply(P(5), 'ঠিকানা দিচ্ছি')).toEqual({ campaign_id: recent, first: false });
        const [r] = await q('SELECT status, first_reply, reply_count, replied_at, read_at FROM campaign_recipients WHERE campaign_id = $1 AND phone = $2', [recent, P(5)]);
        expect(r).toMatchObject({ status: 'read', first_reply: 'দাম কত?', reply_count: 2 });
        expect(r.read_at).not.toBeNull(); // a reply means they saw it

        // older than 7 days: not a campaign reply
        await recipients.recordOutcome({ campaignId: old, phone: P(6), status: 'sent' });
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '8 days' WHERE phone = $1", [P(6)]);
        expect(await recipients.recordReply(P(6), 'hi')).toBeNull();
        // skipped (never sent): not a reply either
        await recipients.recordOutcome({ campaignId: recent, phone: P(7), status: 'skipped', skipReason: 'manual' });
        expect(await recipients.recordReply(P(7), 'hi')).toBeNull();
    });

    test('STOP marks the campaign; summary and every filter', async () => {
        const cid = await newCampaign();
        const add = (i, status, extra = {}) => recipients.recordOutcome({ campaignId: cid, phone: P(i), status, ...extra });
        await add(10, 'sent', { whatsappId: 'wa-10' });
        await add(11, 'sent', { whatsappId: 'wa-11' });
        await add(12, 'sent', { whatsappId: 'wa-12' });
        await add(13, 'failed', { error: 'x' });
        await add(14, 'unconfirmed');
        await add(15, 'skipped', { skipReason: 'not_on_whatsapp' });
        await recipients.markAck('wa-11', 'delivered');
        await recipients.markAck('wa-12', 'read');
        await recipients.markAck('wa-10', 'read');
        await recipients.recordReply(P(10), 'interested');
        expect(await recipients.markOptOut(P(10))).toEqual({ campaign_id: cid });

        expect(await recipients.summary(cid)).toEqual({
            processed: 6, sent: 3, delivered: 3, read: 2, replied: 1, failed: 1, unconfirmed: 1, skipped: 1, opted_out: 1,
        });
        const phones = async (filter) => (await recipients.list(cid, { filter })).map((r) => r.phone).sort();
        expect(await phones('replied')).toEqual([P(10)]);
        expect(await phones('read_no_reply')).toEqual([P(12)]);
        expect(await phones('no_reply')).toEqual([P(11), P(12)]);
        expect(await phones('delivered')).toEqual([P(10), P(11), P(12)]);
        expect(await phones('failed')).toEqual([P(13)]);
        expect(await phones('unconfirmed')).toEqual([P(14)]);
        expect(await phones('skipped')).toEqual([P(15)]);
        expect(await phones('opted_out')).toEqual([P(10)]);
        expect(await phones(null)).toHaveLength(6);
        expect(await phones('nonsense')).toHaveLength(6);
    });
});

describe('report API and tracker counts', () => {
    test('GET /api/campaigns/:id/recipients returns funnel and recipients; the tracker list has seen / replied', async () => {
        const cid = await newCampaign({ total_recipients: 3 });
        await testQuery("INSERT INTO customers (number, name, tags) VALUES ($1, 'Rahim', '[\"interested\"]'::jsonb)", [P(20)]);
        await recipients.recordOutcome({ campaignId: cid, phone: P(20), name: 'R', status: 'sent', whatsappId: 'wa-20' });
        await recipients.markAck('wa-20', 'read');
        await recipients.recordReply(P(20), 'price?');
        await recipients.recordOutcome({ campaignId: cid, phone: P(21), status: 'skipped', skipReason: 'opt_out' });

        const api = await authedRequest(app, 'superadmin');
        const res = await api.get(`/api/campaigns/${cid}/recipients`).expect(200);
        expect(res.body.funnel).toMatchObject({ total: 3, processed: 2, sent: 1, read: 1, replied: 1, skipped: 1 });
        const rahim = res.body.items.find((r) => r.phone === P(20));
        expect(rahim).toMatchObject({ name: 'Rahim', first_reply: 'price?', reply_count: 1, tags: ['interested'] });
        const filtered = await api.get(`/api/campaigns/${cid}/recipients?filter=skipped`).expect(200);
        expect(filtered.body.items.map((r) => r.phone)).toEqual([P(21)]);
        await api.get('/api/campaigns/99999999/recipients').expect(404);
        await api.get('/api/campaigns/abc/recipients').expect(400);

        const all = await db.getAllCampaigns();
        expect(all.find((c) => c.id === cid)).toMatchObject({ read_count: 1, replied_count: 1, skipped_count: 1 });
    });
});

describe('daily quota', () => {
    test('counts only campaign sends that did not fail', async () => {
        const cid = await newCampaign();
        const before = await db.getDailySentCount();
        const ins = (num, type, status, campaignId) => testQuery(
            'INSERT INTO messages (number, text, type, status, campaign_id, timestamp) VALUES ($1, $2, $3, $4, $5, now())',
            [num, 'x', type, status, campaignId],
        );
        await ins(P(30), 'sent', 'sent', cid);       // counts
        await ins(P(31), 'sent', 'delivered', cid);  // counts
        await ins(P(32), 'sent', 'failed', cid);     // failed: no
        await ins(P(33), 'sent', 'sent', null);      // AI / staff reply: no
        await ins(P(34), 'received', null, null);    // incoming: no
        const after = await db.getDailySentCount();
        expect(typeof after).toBe('number');
        expect(after - before).toBe(2);
    });

    test('waitForDailyQuota: waits, resumes on a new day, stops on cancel', async () => {
        const quota = jest.fn()
            .mockResolvedValueOnce({ reached: true, sent: 5, limit: 5 })
            .mockResolvedValueOnce({ reached: true, sent: 5, limit: 5 })
            .mockResolvedValue({ reached: false });
        const onWait = jest.fn();
        const onResume = jest.fn();
        expect(await sendGuard.waitForDailyQuota({ db: { isDailyLimitReached: quota }, onWait, onResume, pollMs: 10 })).toBe(true);
        expect(onWait).toHaveBeenCalledWith({ reached: true, sent: 5, limit: 5 });
        expect(onResume).toHaveBeenCalledTimes(1);

        let cancelled = false;
        const stuck = { isDailyLimitReached: jest.fn().mockResolvedValue({ reached: true, sent: 5, limit: 5 }) };
        const p = sendGuard.waitForDailyQuota({ db: stuck, isCancelled: () => cancelled, pollMs: 10 });
        setTimeout(() => { cancelled = true; }, 30);
        expect(await p).toBe(false);

        expect(await sendGuard.waitForDailyQuota({ db: {} })).toBe(true); // no quota function: go on
        expect(await sendGuard.waitForDailyQuota({ db: { isDailyLimitReached: () => Promise.reject(new Error('db down')) } })).toBe(true);
    });
});

// ── Engines ──────────────────────────────────────────────────────────────────────────────────────
const makeDb = (overrides = {}) => ({
    getAllSettings: jest.fn().mockResolvedValue({
        enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false',
        scheduler_delay_min_ms: '30000', scheduler_delay_max_ms: '45000',
    }),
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
    recordCampaignRecipient: jest.fn().mockResolvedValue({}),
    bulkInsertCancelledMessages: jest.fn().mockResolvedValue({}),
    ...overrides,
});
const ackingIo = () => ({
    to: jest.fn().mockReturnThis(),
    emit: jest.fn((event, data) => {
        if (event === 'service_send_message' && data.reqId) setImmediate(() => schedulerBus.emit('scheduler_msg_sent', { reqId: data.reqId }));
    }),
});

describe('scheduled campaign delay and quota', () => {
    beforeEach(() => sendGuard.setWhatsAppStateProvider(null));

    const startDelay = async (campaign) => {
        const log = jest.spyOn(console, 'log');
        scheduler.clearCampaignState(String(campaign.id));
        jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
        try {
            const p = scheduler.runCampaign(ackingIo(), { message: 'hi', _recoveredTargets: [{ phone: P(40), name: 'X' }], ...campaign }, makeDb());
            for (let k = 0; k < 5; k++) await jest.advanceTimersByTimeAsync(1000);
            scheduler.setCampaignCancelled(String(campaign.id));
            for (let k = 0; k < 90; k++) await jest.advanceTimersByTimeAsync(1000);
            await p;
        } finally {
            jest.clearAllTimers();
            jest.useRealTimers();
            scheduler.clearCampaignState(String(campaign.id));
        }
        const line = log.mock.calls.map((c) => String(c[0])).find((s) => s.includes(`Starting campaign #${campaign.id}`) && s.includes('Delay:'));
        return line && line.match(/Delay: (\d+)-(\d+)ms/).slice(1).map(Number);
    };

    test('uses the campaign delay (delaymin, seconds or ms), else Settings — never the 2000 ms column', async () => {
        expect(await startDelay({ id: 9301, delaymin: 40, delaymax: 60, delay_min: 2000 })).toEqual([40000, 60000]);
        expect(await startDelay({ id: 9302, delaymin: null, delaymax: null, delay_min: 2000, delay_max: 5000 })).toEqual([30000, 45000]);
        expect(await startDelay({ id: 9303, delayMin: 1, delayMax: 2 })).toEqual([5000, 6000]); // 5 s floor
    });

    test('the scheduler waits at the daily limit instead of sending on', async () => {
        const io = ackingIo();
        const mdb = makeDb({
            getAllSettings: jest.fn().mockResolvedValue({ enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false', scheduler_delay_min_ms: '5', scheduler_delay_max_ms: '10' }),
            isDailyLimitReached: jest.fn()
                .mockResolvedValueOnce({ reached: false, sent: 599, limit: 600 }) // start-of-run check
                .mockResolvedValue({ reached: true, sent: 600, limit: 600 }),
        });
        const p = scheduler.runCampaign(io, { id: 9304, message: 'hi', _recoveredTargets: [{ phone: P(41), name: 'Y' }] }, mdb);
        const until = Date.now() + 3000;
        while (Date.now() < until && !io.emit.mock.calls.some(([e, d]) => e === 'process_update' && d.statusDetail === 'quota_wait')) {
            await new Promise((r) => setTimeout(r, 20));
        }
        scheduler.setCampaignCancelled('9304');
        await p;
        scheduler.clearCampaignState('9304');
        const msgs = io.emit.mock.calls.filter(([e]) => e === 'process_update').map(([, d]) => d.message || '');
        expect(msgs.some((m) => /Daily limit reached \(600\/600\)/.test(m))).toBe(true);
        expect(io.emit.mock.calls.filter(([e]) => e === 'service_send_message')).toHaveLength(0);
    });

    test('skipped numbers are tracked for the report', async () => {
        await db.addToSendBlocklist(P(42), 'opt_out', 'STOP');
        const mdb = makeDb({
            getAllSettings: jest.fn().mockResolvedValue({ enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false', scheduler_delay_min_ms: '5', scheduler_delay_max_ms: '10' }),
        });
        mdb.createScheduledCampaign = jest.fn().mockResolvedValue({ id: 777 });
        const service = new CampaignService(ackingIo(), mdb, new Map(), new Map());
        await service.runInstantCampaign('trk-skip', { targets: [{ phone: P(42), name: 'Z' }], text: 'hi', delayMin: 5, delayMax: 10 });
        expect(mdb.recordCampaignRecipient).toHaveBeenCalledWith(expect.objectContaining({ campaignId: 777, phone: P(42), status: 'skipped', skipReason: 'opt_out' }));
    });
});

describe('Smart Resend', () => {
    test('resends only failed numbers that never got it, with names, media and the campaign delay', async () => {
        const attachments = [{ url: '/uploads/offer.jpg', type: 'image/jpeg' }];
        const cid = await newCampaign({ delayMin: 40, delayMax: 70, attachments });
        await testQuery("INSERT INTO customers (number, name) VALUES ($1, 'Karim')", [P(50)]);
        const ins = (num, status) => testQuery(
            "INSERT INTO messages (number, text, type, status, campaign_id) VALUES ($1, 'x', 'sent', $2, $3)", [num, status, cid]);
        await ins(P(50), 'failed');
        await ins(P(51), 'error: timeout');
        await ins(P(52), 'failed');
        await ins(P(52), 'delivered'); // got it on the retry
        await ins(P(53), 'sent');
        await testQuery('UPDATE campaigns SET fail_count = 1 WHERE id = $1', [cid]); // lower than the 3 failed rows

        const run = jest.spyOn(CampaignService.prototype, 'runInstantCampaign').mockResolvedValue(undefined);
        const api = await authedRequest(app, 'superadmin');
        const res = await api.post(`/api/campaigns/${cid}/resend`).expect(200);
        expect(res.body).toMatchObject({ success: true, resentCount: 2 });

        const [, data] = run.mock.calls[0];
        expect(data.targets.map((t) => t.phone).sort()).toEqual([P(50), P(51)]);
        expect(data.targets.find((t) => t.phone === P(50)).name).toBe('Karim');
        expect(data.attachments).toEqual(attachments);
        expect(data).toMatchObject({ delayMin: 40, delayMax: 70, resyncCampaignId: cid });

        const [c] = await q('SELECT fail_count FROM campaigns WHERE id = $1', [cid]);
        expect(c.fail_count).toBe(0); // GREATEST(0, …), not negative
        const left = await q('SELECT status FROM messages WHERE campaign_id = $1 ORDER BY id', [cid]);
        expect(left.map((m) => m.status)).toEqual(['delivered', 'sent']);
    });
});

describe('campaign media and fail count', () => {
    test('attachments are stored; getDueCampaigns uses them, else the template media', async () => {
        const attachments = [{ url: '/uploads/a.jpg', type: 'image/jpeg' }, { url: '/uploads/b.pdf', type: 'application/pdf' }];
        const cid = await newCampaign({ attachments, scheduled_at: new Date(Date.now() - 1000).toISOString() });
        const due = (await db.getDueCampaigns()).find((c) => c.id === cid);
        expect(due).toMatchObject({ attachments, media_path: '/uploads/a.jpg', media_type: 'image/jpeg' });

        expect(campaignAttachments({ template_media_path: '/uploads/t.jpg', template_media_type: 'image/jpeg' }))
            .toEqual([{ url: '/uploads/t.jpg', type: 'image/jpeg' }]);
        expect(campaignAttachments({ template_media_path: JSON.stringify([{ url: '/u/1.jpg' }, { nope: 1 }]) })).toEqual([{ url: '/u/1.jpg' }]);
        expect(campaignAttachments({ attachments: '[]', template_media_path: null })).toEqual([]);
        expect(campaignAttachments(null)).toEqual([]);
        await testQuery("UPDATE campaigns SET status = 'completed' WHERE id = $1", [cid]);
    });

    test('incrementCampaignFailCount works (it set a column that does not exist)', async () => {
        const cid = await newCampaign();
        await db.incrementCampaignFailCount(cid, 3);
        const [c] = await q('SELECT fail_count FROM campaigns WHERE id = $1', [cid]);
        expect(c.fail_count).toBe(3);
    });
});

describe('AI context', () => {
    test('failed and cancelled sends are not shown to the AI', async () => {
        const ins = (type, text, status) => testQuery(
            'INSERT INTO messages (number, text, type, status) VALUES ($1, $2, $3, $4)', [P(60), text, type, status]);
        await ins('received', 'hello', null);
        await ins('sent', 'never arrived', 'failed');
        await ins('sent', 'cancelled one', 'error: cancelled');
        await ins('sent', 'our answer', 'delivered');
        const ctx = await db.getConversationContext(P(60), 10);
        expect(ctx).toBe('Customer: hello\nAI: our answer');
    });
});

// ── 5,000 numbers (the size of the first real campaign) ──────────────────────────────────────────
describe('5,000 recipients', () => {
    const BIG = (i) => `88017970${String(i).padStart(5, '0')}`;
    let groupId;
    afterAll(async () => {
        await testQuery("DELETE FROM customers WHERE number LIKE '88017970%'");
        if (groupId) await testQuery('DELETE FROM groups WHERE id = $1', [groupId]);
    });

    test('a 5,000-contact import in one request fits the body limit and lands in the group', async () => {
        const g = await db.addGroup('trk 5k import');
        groupId = g.id;
        const contacts = Array.from({ length: 5000 }, (_, i) => ({ name: `Bulk Customer ${i}`, number: BIG(i), city: 'Dhaka' }));
        expect(JSON.stringify({ contacts }).length).toBeGreaterThan(100 * 1024); // over the old 100 KB limit
        const api = await authedRequest(app, 'superadmin');
        const res = await api.post('/api/contacts/bulk').send({ contacts, groupId }).expect(200);
        expect(res.body).toMatchObject({ success: true, count: 5000 });
        expect((await db.getContactsByGroup(groupId)).length).toBe(5000);
    }, 120000);

    test('engine: 5,000 targets, daily limit 100 — sends exactly 100, then waits for tomorrow', async () => {
        sendGuard.setWhatsAppStateProvider(null);
        const io = ackingIo();
        const sends = () => io.emit.mock.calls.filter(([e]) => e === 'service_send_message').length;
        const mdb = makeDb({
            getAllSettings: jest.fn().mockResolvedValue({ enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false' }),
            isDailyLimitReached: jest.fn(async () => ({ reached: sends() >= 100, sent: sends(), limit: 100 })),
            createScheduledCampaign: jest.fn().mockResolvedValue({ id: 778 }),
            isNumberBlocked: jest.fn().mockResolvedValue(null),
        });
        const cancelled = new Map();
        const service = new CampaignService(io, mdb, cancelled, new Map());
        const targets = Array.from({ length: 5000 }, (_, i) => ({ name: `C${i}`, phone: BIG(i) }));
        const run = service.runInstantCampaign('trk-5k', { targets, text: 'Hi {{name}}', delayMin: 1, delayMax: 2 });
        const until = Date.now() + 100000;
        while (Date.now() < until && !io.emit.mock.calls.some(([e, d]) => e === 'process_update' && d.statusDetail === 'quota_wait')) {
            await new Promise((r) => setTimeout(r, 50));
        }
        await new Promise((r) => setTimeout(r, 200)); // still waiting, nothing more sent
        expect(sends()).toBe(100);
        cancelled.set('trk-5k', true);
        await run;
        expect(sends()).toBe(100);
        const sent = io.emit.mock.calls.filter(([e]) => e === 'service_send_message').map(([, d]) => d.to);
        expect(new Set(sent).size).toBe(100); // no number twice
    }, 150000);

    test('report over 5,000 rows stays fast', async () => {
        const cid = await newCampaign({ total_recipients: 5000 });
        await testQuery(
            `INSERT INTO campaign_recipients (campaign_id, phone, status, sent_at, read_at, replied_at, first_reply, reply_count)
             SELECT $1, '88017970' || lpad(i::text, 5, '0'),
                    CASE WHEN i % 10 = 0 THEN 'failed' WHEN i % 3 = 0 THEN 'read' ELSE 'delivered' END,
                    CASE WHEN i % 10 = 0 THEN NULL ELSE now() END,
                    CASE WHEN i % 3 = 0 AND i % 10 <> 0 THEN now() END,
                    CASE WHEN i % 7 = 0 AND i % 10 <> 0 THEN now() END,
                    CASE WHEN i % 7 = 0 AND i % 10 <> 0 THEN 'price?' END,
                    CASE WHEN i % 7 = 0 AND i % 10 <> 0 THEN 1 ELSE 0 END
               FROM generate_series(0, 4999) i`,
            [cid],
        );
        const t0 = Date.now();
        const s = await recipients.summary(cid);
        const page = await recipients.list(cid, { filter: 'read_no_reply', limit: 1000 });
        const api = await authedRequest(app, 'superadmin');
        await api.get(`/api/campaigns/${cid}/recipients?limit=1000`).expect(200);
        expect(Date.now() - t0).toBeLessThan(3000);
        expect(s).toMatchObject({ processed: 5000, failed: 500 });
        expect(s.sent + s.failed).toBe(5000);
        expect(page.length).toBeGreaterThan(0);
        expect(page.every((r) => r.status === 'read' && r.replied_at === null)).toBe(true);
    }, 60000);
});

describe('campaign name (instant campaigns)', () => {
    test('run-instant passes the name; the service stores it, trimmed, or falls back to a dated name', async () => {
        const run = jest.spyOn(CampaignService.prototype, 'runInstantCampaign').mockResolvedValue(undefined);
        const api = await authedRequest(app, 'superadmin');
        await api.post('/api/campaigns/run-instant')
            .send({ name: 'Winter offer – Dhaka', targets: [{ phone: P(70), name: 'A' }], text: 'name test' }).expect(200);
        expect(run.mock.calls[0][1]).toMatchObject({ name: 'Winter offer – Dhaka' });
        run.mockRestore();

        const created = [];
        const mdb = makeDb({
            getAllSettings: jest.fn().mockResolvedValue({ enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false' }),
            createScheduledCampaign: jest.fn(async (c) => { created.push(c.name); return { id: 779 }; }),
            isNumberBlocked: jest.fn().mockResolvedValue(null),
        });
        sendGuard.setWhatsAppStateProvider(null);
        const svc = new CampaignService(ackingIo(), mdb, new Map(), new Map());
        await svc.runInstantCampaign('trk-name-1', { name: '  Eid sale  ', targets: [{ phone: P(71), name: 'B' }], text: 'x', delayMin: 1, delayMax: 2 });
        await svc.runInstantCampaign('trk-name-2', { targets: [{ phone: P(72), name: 'C' }], text: 'y', delayMin: 1, delayMax: 2 });
        expect(created[0]).toBe('Eid sale');
        expect(created[1]).toMatch(/^Instant Campaign /);
    }, 60000);
});
