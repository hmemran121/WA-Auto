// Outbox dispatcher (workers/outbox-dispatcher.js). Regression: outgoing_queue.options / metadata /
// media_payload are jsonb, so PostgreSQL returns objects; JSON.parse(object) threw on every item, the item
// stayed 'sending' and was reset to 'pending' every 3 minutes, and nothing queued (AI replies) was sent.
const hubState = require('../../socket/hub-state');
const dispatcher = require('../../workers/outbox-dispatcher');
const { parseJson } = require('../../utils/json');

const makeCtx = (items) => {
    const emitted = [];
    const db = {
        resetStaleOutbox: jest.fn().mockResolvedValue({ changes: 0 }),
        getPendingFromOutbox: jest.fn().mockResolvedValueOnce(items).mockResolvedValue([]),
        updateOutboxStatus: jest.fn().mockResolvedValue({ changes: 1 }),
    };
    return {
        emitted,
        ctx: {
            db,
            io: {},
            parseJson,
            phoneFormatter: { isLid: (id) => String(id).endsWith('@lid') },
            emitToService: (io, event, payload) => emitted.push([event, payload]),
        },
    };
};

let logs;
beforeEach(() => {
    jest.useFakeTimers();
    hubState.setWaStatus({ state: 'ready', data: null, error: null });
    logs = [jest.spyOn(console, 'log').mockImplementation(() => {}), jest.spyOn(console, 'error').mockImplementation(() => {})];
});
afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    hubState.resetHubState();
    logs.forEach((s) => s.mockRestore());
});

test('jsonb columns arrive as objects and the message is sent (AI reply from the outbox)', async () => {
    const { ctx, emitted } = makeCtx([{
        id: 7, chat_id: '8801711000111@c.us', text: 'ইলিশ আজ ১২০০ টাকা কেজি।',
        options: {}, metadata: { customer_number: '8801711000111', contactName: 'Rahim' }, media_payload: null,
    }]);
    dispatcher.start(ctx);
    await jest.advanceTimersByTimeAsync(4000);
    expect(ctx.db.updateOutboxStatus).toHaveBeenCalledWith(7, 'sending');
    expect(emitted).toEqual([['service_send_message', {
        chatId: '8801711000111@c.us', text: 'ইলিশ আজ ১২০০ টাকা কেজি।', mediaPath: null, mediaType: null,
        options: {}, queueId: 7, sentVia: 'ai', to: '8801711000111', contactName: 'Rahim',
    }]]);
    expect(console.error).not.toHaveBeenCalled();
});

test('legacy JSON text in the columns still works; media and system memos are passed on', async () => {
    const { ctx, emitted } = makeCtx([{
        id: 8, chat_id: '12345@lid', text: null,
        options: '{"caption":"x"}', metadata: '{"isSystemMemo":true}', media_payload: { url: '/uploads/a.jpg', type: 'image/jpeg' },
    }]);
    dispatcher.start(ctx);
    await jest.advanceTimersByTimeAsync(4000);
    expect(emitted[0][1]).toMatchObject({
        chatId: '12345@lid', mediaPath: '/uploads/a.jpg', mediaType: 'image/jpeg', options: { caption: 'x' },
        sentVia: 'system', to: '12345', contactName: 'Customer', queueId: 8,
    });
});

test('F8: a reply to WhatsApp\'s system account (0@c.us) is failed permanently and never sent', async () => {
    const { ctx, emitted } = makeCtx([
        { id: 11, chat_id: '0@c.us', text: 'auto reply', options: {}, metadata: {} },
        { id: 12, chat_id: '8801711000111@c.us', text: 'real customer', options: {}, metadata: {} },
    ]);
    dispatcher.start(ctx);
    await jest.advanceTimersByTimeAsync(6000);
    expect(ctx.db.updateOutboxStatus).toHaveBeenCalledWith(11, 'failed', 'WhatsApp system account: never sent', true);
    expect(ctx.db.updateOutboxStatus).not.toHaveBeenCalledWith(11, 'sending');
    expect(emitted.map(([, p]) => p.queueId)).toEqual([12]);
});

test('a malformed chat id is failed permanently and not sent; nothing happens while WhatsApp is not ready', async () => {
    const { ctx, emitted } = makeCtx([{ id: 9, chat_id: '@c.us', options: {}, metadata: {} }]);
    dispatcher.start(ctx);
    await jest.advanceTimersByTimeAsync(4000);
    expect(ctx.db.updateOutboxStatus).toHaveBeenCalledWith(9, 'failed', 'Malformed Chat ID (Empty Number)', true);
    expect(emitted).toEqual([]);

    hubState.setWaStatus({ state: 'qr', data: null, error: null });
    const idle = makeCtx([{ id: 10, chat_id: '8801711000111@c.us', options: {}, metadata: {} }]);
    dispatcher.start(idle.ctx);
    await jest.advanceTimersByTimeAsync(8000);
    expect(idle.ctx.db.getPendingFromOutbox).not.toHaveBeenCalled();
});
