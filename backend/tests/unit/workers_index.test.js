// B-5.2: workers moved out of server.js keep their intervals; none start under NODE_ENV=test.
const workers = require('../../workers');

const fakeDb = () => ({
    resetStaleOutbox: jest.fn().mockResolvedValue({ changes: 0 }),
    resetStaleAIConfigs: jest.fn().mockResolvedValue({ changes: 0 }),
    resetStaleAIRetryTasks: jest.fn().mockResolvedValue(),
    getBusinessProfile: jest.fn().mockResolvedValue(null),
    getPendingAIRetryTasks: jest.fn().mockResolvedValue([]),
});

describe('workers/index', () => {
    test('startAll does nothing under NODE_ENV=test', () => {
        const spy = jest.spyOn(global, 'setInterval');
        expect(workers.startAll({})).toBe(false);
        expect(spy).not.toHaveBeenCalled();
        spy.mockRestore();
    });

    test('outside test mode every worker starts with its original interval', () => {
        const env = process.env.NODE_ENV;
        const spy = jest.spyOn(global, 'setInterval').mockImplementation(() => ({ unref() {} }));
        const log = jest.spyOn(console, 'log').mockImplementation(() => {});
        try {
            process.env.NODE_ENV = 'development';
            const ok = workers.startAll({
                db: fakeDb(), io: {}, aiService: {}, phoneFormatter: {}, parseJson: JSON.parse,
                emitToService: jest.fn(), emitToChat: jest.fn(), requestInboxSync: jest.fn(),
                chatWorkspace: {}, conversations: {}, webPush: {},
            });
            expect(ok).toBe(true);
            expect(spy.mock.calls.map((c) => c[1]).sort((a, b) => a - b)).toEqual([
                4000,              // outbox dispatcher
                30 * 1000,         // chat reminders
                2 * 60000,         // AI retry
                10 * 60 * 1000,    // inbox delta sync
                30 * 60000,        // AI config recovery
                1000 * 60 * 30,    // memory pulse
            ]);
        } finally {
            process.env.NODE_ENV = env;
            spy.mockRestore();
            log.mockRestore();
        }
    });
});
