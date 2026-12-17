// workers/ai-retry.js: recovered messages go through the normal auto-reply (drafts, handover, media), once.
jest.mock('../../core/messaging/auto-reply', () => ({ runAutoReply: jest.fn() }));
const { runAutoReply } = require('../../core/messaging/auto-reply');
const { recoverUnrepliedMessages, retryPendingTasks } = require('../../workers/ai-retry');

const NOW = Date.parse('2026-12-17T12:00:00Z');
const ago = (min) => new Date(NOW - min * 60000);
const row = (id, number, text, min, extra = {}) => ({ id, number, text, timestamp: ago(min), whatsapp_id: `w${id}`, contact_name: 'Rahim', ...extra });
let ctx;
beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
    runAutoReply.mockReset().mockResolvedValue({ status: 'queued' });
    ctx = { phoneFormatter: { formatNumber: (n) => String(n).split('@')[0] }, parseJson: (v) => (typeof v === 'string' ? JSON.parse(v) : v), db: {
        getBusinessProfile: jest.fn().mockResolvedValue({ ai_auto_reply_enabled: 'true' }),
        getUnrepliedIncomingMessages: jest.fn().mockResolvedValue([]),
        hasRepliedSince: jest.fn().mockResolvedValue(false),
        addAIRetryTask: jest.fn().mockResolvedValue({ id: 1 }),
        getPendingAIRetryTasks: jest.fn().mockResolvedValue([]),
        updateAIRetryStatus: jest.fn().mockResolvedValue({ changes: 1 }),
        deleteAIRetryTask: jest.fn().mockResolvedValue({ changes: 1 }),
    } };
});
afterEach(() => jest.restoreAllMocks());

describe('recovery scan', () => {
    test('a message the live reply may still be working on is left alone, with the whole chat', async () => {
        ctx.db.getUnrepliedIncomingMessages.mockResolvedValue([row(1, 'A', 'হ্যালো', 10), row(2, 'A', 'ইলিশ আছে?', 1), row(3, 'B', 'রুই আছে?', 10)]);
        await recoverUnrepliedMessages(ctx, NOW);
        expect(ctx.db.addAIRetryTask.mock.calls.map((c) => c[0])).toEqual(['B']);
    });
    test('one task per customer, for the newest message; photos without text do not stop the scan', async () => {
        ctx.db.getUnrepliedIncomingMessages.mockResolvedValue([
            row(1, 'P', null, 20, { media_path: '/uploads/a.jpg', media_type: 'image/jpeg' }), row(2, 'A', 'হ্যালো', 12), row(3, 'A', 'দাম কত?', 10)]);
        await recoverUnrepliedMessages(ctx, NOW);
        expect(ctx.db.addAIRetryTask.mock.calls).toEqual([
            ['P', null, expect.objectContaining({ messageId: 1, mediaPath: '/uploads/a.jpg', mediaType: 'image/jpeg' })],
            ['A', 'দাম কত?', expect.objectContaining({ messageId: 3, whatsappId: 'w3', customerNumber: 'A', receivedAt: ago(10).toISOString() })],
        ]);
    });
    test('a stop request is never answered; AI switched off: no scan', async () => {
        ctx.db.getUnrepliedIncomingMessages.mockResolvedValue([row(1, 'A', 'আর মেসেজ দিবেন না', 10)]);
        await recoverUnrepliedMessages(ctx, NOW);
        expect(ctx.db.addAIRetryTask).not.toHaveBeenCalled();
        ctx.db.getBusinessProfile.mockResolvedValue({ ai_auto_reply_enabled: 'false' });
        ctx.db.getUnrepliedIncomingMessages.mockClear();
        await recoverUnrepliedMessages(ctx, NOW);
        expect(ctx.db.getUnrepliedIncomingMessages).not.toHaveBeenCalled();
    });
});

describe('retry', () => {
    const task = (id, p) => ({ id, payload: { userMessage: 'কনফার্ম', customerNumber: 'A', receivedAt: ago(10).toISOString(), ...p } });
    test('the normal auto-reply runs, with the message ids (order drafts are created once)', async () => {
        ctx.db.getPendingAIRetryTasks.mockResolvedValue([task(5, { messageId: 7, whatsappId: 'w7', notifyName: 'Rahim' })]);
        await retryPendingTasks(ctx, NOW);
        expect(runAutoReply).toHaveBeenCalledWith(ctx, expect.objectContaining({
            from: 'A', cleanFrom: 'A', text: 'কনফার্ম', whatsappId: 'w7', savedMsgId: 7, notifyName: 'Rahim', media: null, isRetry: true }));
        expect(ctx.db.updateAIRetryStatus).toHaveBeenLastCalledWith(5, 'done', 'queued');
    });
    test('a failure counts one try and is kept for the next round', async () => {
        runAutoReply.mockResolvedValue({ status: 'retry', error: 'quota' });
        ctx.db.getPendingAIRetryTasks.mockResolvedValue([task(5)]);
        await retryPendingTasks(ctx, NOW);
        expect(ctx.db.updateAIRetryStatus).toHaveBeenLastCalledWith(5, 'failed', 'quota');
    });
    test('a thrown error counts too, and the next task still runs', async () => {
        runAutoReply.mockRejectedValueOnce(new Error('boom'));
        ctx.db.getPendingAIRetryTasks.mockResolvedValue([task(5), task(6, { customerNumber: 'B' })]);
        await retryPendingTasks(ctx, NOW);
        expect(ctx.db.updateAIRetryStatus).toHaveBeenCalledWith(5, 'failed', 'boom');
        expect(ctx.db.updateAIRetryStatus).toHaveBeenLastCalledWith(6, 'done', 'queued');
    });
    test('answered meanwhile, older than a day, or superseded by a newer message: no AI reply', async () => {
        ctx.db.hasRepliedSince.mockImplementation(async (n) => n === 'R');
        ctx.db.getPendingAIRetryTasks.mockResolvedValue([
            task(1, { customerNumber: 'R' }), task(2, { customerNumber: 'O', receivedAt: ago(25 * 60).toISOString() }),
            task(3, { userMessage: 'first' }), task(4, { userMessage: 'second', receivedAt: ago(9).toISOString() })]);
        await retryPendingTasks(ctx, NOW);
        expect(runAutoReply.mock.calls.map((c) => c[1].text)).toEqual(['second']);
        expect(ctx.db.updateAIRetryStatus.mock.calls.filter((c) => c[1] === 'done').map((c) => c[0]).sort()).toEqual([1, 2, 3, 4]);
    });
});
