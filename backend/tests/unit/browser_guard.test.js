// 2026-12-17: the hourly "zombie" cleanup closed WhatsApp's own Chrome, and the worker then stayed
// 'authenticated' for good: no message went out.
const fs = require('fs');
const path = require('path');
const { createBrowserGuard, CONFIRM_AFTER_MS, STUCK_MS, RESTART_GAP_MS } = require('../../core/whatsapp/browser-guard');

let s; let guard; let calls;
beforeEach(() => {
    s = { state: 'authenticated', connected: true, paused: false, now: 1000 };
    calls = { restart: [], confirm: 0 };
    guard = createBrowserGuard({
        getState: () => s.state, isBrowserConnected: () => s.connected, isPaused: () => s.paused, now: () => s.now,
        confirmReady: async () => { calls.confirm += 1; }, restart: async (reason) => { calls.restart.push(reason); },
    });
});

test.each(['authenticated', 'ready'])('browser gone in state %s: restart, but not twice in a row', async (state) => {
    s.state = state; s.connected = false;
    await guard.check();
    await guard.check();
    expect(calls.restart).toEqual(['Browser closed']);
    s.now += RESTART_GAP_MS;
    await guard.check();
    expect(calls.restart).toHaveLength(2);
});

test('signed in, browser alive: READY is tried again; restart only after 15 minutes', async () => {
    await guard.check();
    expect(calls.confirm).toBe(0); // the library gets a moment to send READY itself
    s.now += CONFIRM_AFTER_MS;
    await guard.check();
    s.now += STUCK_MS - CONFIRM_AFTER_MS - 1;
    await guard.check();
    expect(calls).toEqual({ restart: [], confirm: 2 });
    s.now += 1;
    await guard.check();
    expect(calls.restart).toEqual(['Signed in but never READY']);
});

test('the 15 minutes start again when READY came in between', async () => {
    await guard.check();
    s.state = 'ready'; s.now += STUCK_MS;
    await guard.check();
    s.state = 'authenticated';
    await guard.check();
    expect(calls.restart).toEqual([]);
});

test.each(['initial', 'qr', 'error', 'auth_failure'])('state %s is left alone', async (state) => {
    s.state = state; s.connected = false;
    await guard.check();
    expect(calls).toEqual({ restart: [], confirm: 0 });
});

test('nothing during a manual logout; a failing check does not throw', async () => {
    s.connected = false; s.paused = true;
    await guard.check();
    expect(calls.restart).toEqual([]);
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const bad = createBrowserGuard({ getState: () => 'ready', isBrowserConnected: () => { throw new Error('x'); }, restart: jest.fn(), confirmReady: jest.fn() });
    await expect(bad.check()).resolves.toBeUndefined();
    jest.restoreAllMocks();
});

test('the resource watchdog never stops a process or touches the WhatsApp session', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../resource-watchdog.js'), 'utf8');
    expect(src).not.toMatch(/require\('child_process'\)|Stop-Process|taskkill|unlinkSync|rmSync/);
});
