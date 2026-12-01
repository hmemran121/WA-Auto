/**
 * Phase A-9: generic 500 responses (I-15) and the uncaught-exception crash policy.
 */
'use strict';

const express = require('express');
const request = require('supertest');
const { sanitizeServerErrors, errorHandler, GENERIC_MESSAGE } = require('../../core/http/error-responses');
const { installFatalHandlers } = require('../../core/process/fatal-handlers');

const buildApp = () => {
    const app = express();
    app.use(sanitizeServerErrors);
    app.use(express.json());
    app.get('/json500', (req, res) => res.status(500).json({ success: false, error: 'relation "secret_table" does not exist' }));
    app.get('/text500', (req, res) => res.status(500).send('ENOENT: /srv/app/backend/uploads/x'));
    app.get('/throws', () => { throw new Error('boom at /srv/app/db.js:42'); });
    app.get('/bad', (req, res) => res.status(400).json({ success: false, error: 'Amount is required' }));
    app.get('/unavailable', (req, res) => res.status(503).json({ success: false, error: 'WhatsApp not connected' }));
    app.post('/echo', (req, res) => res.json(req.body));
    app.use(errorHandler);
    return app;
};

describe('500 responses do not leak internals', () => {
    const app = buildApp();
    let spy;
    beforeEach(() => { spy = jest.spyOn(console, 'error').mockImplementation(() => {}); });
    afterEach(() => spy.mockRestore());

    test('json 500 body is replaced, detail is logged with the request id', async () => {
        const res = await request(app).get('/json500').expect(500);
        expect(res.body).toEqual({ success: false, error: GENERIC_MESSAGE, requestId: res.headers['x-request-id'] });
        expect(JSON.stringify(res.body)).not.toMatch(/secret_table/);
        expect(spy.mock.calls.flat().join(' ')).toMatch(new RegExp(`${res.headers['x-request-id']}.*secret_table`));
    });

    test('plain-text 500 and thrown errors are generic too', async () => {
        const a = await request(app).get('/text500').expect(500);
        expect(a.text).not.toMatch(/uploads/);
        const b = await request(app).get('/throws').expect(500);
        expect(b.body.error).toBe(GENERIC_MESSAGE);
        expect(b.text).not.toMatch(/db\.js/);
    });

    test('4xx and 503 messages are kept (they are meant for the user)', async () => {
        expect((await request(app).get('/bad').expect(400)).body.error).toBe('Amount is required');
        expect((await request(app).get('/unavailable').expect(503)).body.error).toBe('WhatsApp not connected');
    });

    test('invalid JSON is a 400, not a 500', async () => {
        const res = await request(app).post('/echo').set('Content-Type', 'application/json').send('{"a":').expect(400);
        expect(res.body.success).toBe(false);
    });
});

describe('uncaught exception policy', () => {
    test('logs, runs cleanup, then exits with code 1', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const calls = [];
        const { onUncaught } = installFatalHandlers('unit', {
            register: false,
            cleanup: async () => { calls.push('cleanup'); },
            exit: (code) => calls.push(`exit:${code}`),
        });
        await onUncaught(new Error('kaboom'));
        expect(calls).toEqual(['cleanup', 'exit:1']);
        spy.mockRestore();
    });

    test('still exits when cleanup throws', async () => {
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        const exits = [];
        const { onUncaught } = installFatalHandlers('unit', {
            register: false,
            cleanup: () => { throw new Error('browser already gone'); },
            exit: (code) => exits.push(code),
        });
        await onUncaught(new Error('kaboom'));
        expect(exits).toEqual([1]);
        spy.mockRestore();
    });
});
