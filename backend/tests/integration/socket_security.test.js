/**
 * Phase A-4: Socket.io security, over real connections to the hub on an ephemeral port.
 *  - handshake authentication (user cookie/bearer, worker service token) and origin check
 *  - per-event policy (browser permissions, service-only events)
 *  - hub -> worker commands reach only the worker, never browsers
 */
'use strict';

const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { tokenFor } = require('../helpers/auth');
const { getServiceToken } = require('../../core/auth/service-token');

const { httpServer, io } = app;
let url;
const opened = [];

/** Resolves with a connected socket, or rejects with the connect_error message. */
const open = (options = {}) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, transports: ['polling', 'websocket'], ...options });
    opened.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', (err) => reject(new Error(err.message)));
});

const asUser = async (role, extra = {}) => open({ auth: { token: await tokenFor(role) }, ...extra });
const asService = () => open({ auth: { serviceToken: getServiceToken() } });

/** Resolves true if `event` arrives on `socket` within `ms`, else false. */
const receives = (socket, event, ms = 400, predicate = () => true) => new Promise((resolve) => {
    const timer = setTimeout(() => { socket.off(event, onEvent); resolve(false); }, ms);
    function onEvent(payload) {
        if (!predicate(payload)) return;
        clearTimeout(timer);
        socket.off(event, onEvent);
        resolve(true);
    }
    socket.on(event, onEvent);
});

beforeAll((done) => {
    httpServer.listen(0, '127.0.0.1', () => {
        url = `http://127.0.0.1:${httpServer.address().port}`;
        done();
    });
});

afterAll((done) => {
    opened.forEach((s) => s.close());
    io.close(() => done());
});

describe('policy coverage (static)', () => {
    const fs = require('fs');
    const path = require('path');
    const { BROWSER_EVENTS, SERVICE_EVENTS } = require('../../core/auth/socket-policy');
    const known = new Set([...Object.keys(BROWSER_EVENTS), ...SERVICE_EVENTS, 'disconnect']);

    test('every event the hub listens for has a policy entry (otherwise it would be silently dropped)', () => {
        // The hub handlers live in socket/ since B-5.4 (server.js is scanned too, for anything left there)
        const root = path.join(__dirname, '../..');
        const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
            .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : e.name.endsWith('.js') ? [path.join(d, e.name)] : []));
        const src = [path.join(root, 'server.js'), ...walk(path.join(root, 'socket'))]
            .map((f) => fs.readFileSync(f, 'utf8').replace(/^\s*\/\/.*$/gm, '')).join('\n');
        const events = [...src.matchAll(/socket\.on\('([^']+)'/g)].map((m) => m[1]);
        expect(events.length).toBeGreaterThan(20);
        expect(events.filter((e) => !known.has(e))).toEqual([]);
    });

    test('every event the frontend emits is an allowed browser event', () => {
        const srcDir = path.join(__dirname, '../../../frontend/src');
        const walk = (d) => fs.readdirSync(d, { withFileTypes: true })
            .flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : /\.(tsx?|jsx?)$/.test(e.name) ? [path.join(d, e.name)] : []));
        const emitted = new Set();
        for (const f of walk(srcDir)) {
            for (const m of fs.readFileSync(f, 'utf8').matchAll(/socket(?:Instance)?\??\.emit\(\s*['"]([^'"]+)['"]/g)) emitted.add(m[1]);
        }
        expect(emitted.size).toBeGreaterThan(5);
        expect([...emitted].filter((e) => !BROWSER_EVENTS[e])).toEqual([]);
    });
});

describe('handshake authentication', () => {
    test('a client without credentials is rejected', async () => {
        await expect(open()).rejects.toThrow(/Authentication error/);
    });

    test('a forged service token is rejected', async () => {
        await expect(open({ auth: { serviceToken: 'not-the-token' } })).rejects.toThrow(/invalid service token/);
    });

    test('the WhatsApp worker connects with the service token', async () => {
        await expect(asService()).resolves.toBeDefined();
    });

    test('a signed-in user connects with a bearer token in the handshake', async () => {
        await expect(asUser('operator')).resolves.toBeDefined();
    });

    test('a signed-in user connects with the HttpOnly session cookie (browser path)', async () => {
        const token = await tokenFor('operator');
        await expect(open({ transports: ['polling'], extraHeaders: { cookie: `wa_at=${token}` } })).resolves.toBeDefined();
    });

    test('a cross-site browser origin is rejected even with a valid session (WebSocket hijacking)', async () => {
        const token = await tokenFor('superadmin');
        await expect(open({
            transports: ['polling'],
            extraHeaders: { cookie: `wa_at=${token}`, origin: 'https://evil.example' },
        })).rejects.toThrow();
    });
});

describe('event policy', () => {
    let worker;
    beforeAll(async () => {
        worker = await asService();
        // The hub refuses dashboard sends while WhatsApp is not ready (shown as failed, not lost)
        worker.emit('service_status_update', { state: 'ready' });
        await new Promise((r) => setTimeout(r, 100));
    });

    test('operator send-message reaches the worker, and no browser receives the command', async () => {
        const operator = await asUser('operator');
        const bystander = await asUser('manager');
        const workerGotIt = receives(worker, 'service_send_message', 1500, (p) => p && p.text === 'policy-check');
        const browserGotIt = receives(bystander, 'service_send_message', 1500);
        operator.emit('send-message', { to: '8801700000000', text: 'policy-check' });
        expect(await workerGotIt).toBe(true);
        expect(await browserGotIt).toBe(false);
    });

    test('an accountant cannot send WhatsApp messages over the socket', async () => {
        const accountant = await asUser('accountant');
        const workerGotIt = receives(worker, 'service_send_message', 600, (p) => p && p.text === 'accountant-try');
        accountant.emit('send-message', { to: '8801700000000', text: 'accountant-try' });
        expect(await workerGotIt).toBe(false);
    });

    test('an operator cannot restart the WhatsApp session; a manager can', async () => {
        const operator = await asUser('operator');
        const blocked = receives(worker, 'service_restart', 600);
        operator.emit('restart-service', { clearSession: false });
        expect(await blocked).toBe(false);

        const manager = await asUser('manager');
        const allowed = receives(worker, 'service_restart', 1500);
        manager.emit('restart-service', { clearSession: false });
        expect(await allowed).toBe(true);
    });

    test('a browser cannot impersonate the worker (fake service_status_update is dropped)', async () => {
        const attacker = await asUser('superadmin');
        const victim = await asUser('operator');
        const spoofed = receives(victim, 'status_update', 600, (s) => s && s.state === 'spoofed');
        attacker.emit('service_status_update', { state: 'spoofed' });
        expect(await spoofed).toBe(false);
    });

    test('the worker\'s real status updates still reach browsers', async () => {
        const viewer = await asUser('operator');
        const got = receives(viewer, 'status_update', 1500, (s) => s && s.state === 'initial');
        worker.emit('service_status_update', { state: 'initial' });
        expect(await got).toBe(true);
    });

    test('the worker cannot use browser commands (e.g. send-message)', async () => {
        const otherWorker = await asService();
        const got = receives(worker, 'service_send_message', 600, (p) => p && p.text === 'from-worker');
        otherWorker.emit('send-message', { to: '8801700000000', text: 'from-worker' });
        expect(await got).toBe(false);
    });
});
