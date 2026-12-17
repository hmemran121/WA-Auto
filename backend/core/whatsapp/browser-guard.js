'use strict';
/**
 * browser-guard.js: notices that the WhatsApp client is stuck and asks for a restart (2026-12-17).
 *
 * The health check in whatsapp-service.js runs only in state 'ready'. When Chrome was closed while the state was
 * 'authenticated', nothing looked any more: the screen said "connected" and no message went out until somebody
 * restarted the app. This one also covers 'authenticated':
 *   - the browser is gone                       -> restart at the next check
 *   - signed in for 15 minutes without READY    -> restart (the first sync of a slow laptop takes ~10 minutes)
 * From 12 seconds after the sign-in, every other check retries the READY fallback.
 */
const CHECK_MS = 15 * 1000;
/** whatsapp-web.js gets this long to send READY itself. */
const CONFIRM_AFTER_MS = 12 * 1000;
const STUCK_MS = 15 * 60 * 1000;
/** A restart needs time to open Chrome: never two in a row. */
const RESTART_GAP_MS = 2 * 60 * 1000;

/**
 * deps: getState() -> 'initial' | 'authenticated' | 'ready' | ...; isBrowserConnected() -> boolean;
 *       isPaused() -> true during a manual logout; confirmReady() -> tries the READY fallback; restart(reason)
 */
const createBrowserGuard = ({ getState, isBrowserConnected, isPaused = () => false, confirmReady, restart, now = Date.now }) => {
    let authenticatedSince = null;
    let lastRestartAt = -Infinity;
    let busy = false;

    const check = async () => {
        const state = getState();
        if (state !== 'authenticated') authenticatedSince = null;
        else if (authenticatedSince === null) authenticatedSince = now();
        if (busy || isPaused() || (state !== 'authenticated' && state !== 'ready')) return;

        busy = true;
        try {
            let reason = null;
            if (!isBrowserConnected()) reason = 'Browser closed';
            else if (authenticatedSince !== null && now() - authenticatedSince >= STUCK_MS) reason = 'Signed in but never READY';

            if (reason) {
                if (now() - lastRestartAt < RESTART_GAP_MS) return;
                lastRestartAt = now();
                authenticatedSince = null;
                await restart(reason);
            } else if (state === 'authenticated' && now() - authenticatedSince >= CONFIRM_AFTER_MS) {
                await confirmReady();
            }
        } catch (err) {
            console.warn('[WA-Guard] Check failed:', err.message);
        } finally {
            busy = false;
        }
    };

    return { check, start: () => setInterval(check, CHECK_MS) };
};

module.exports = { createBrowserGuard, CHECK_MS, CONFIRM_AFTER_MS, STUCK_MS, RESTART_GAP_MS };
