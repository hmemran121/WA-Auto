/**
 * fatal-handlers.js — process-level crash policy (Phase A-9).
 *
 * After an uncaughtException the process state is undefined (half-finished writes, broken sockets,
 * held locks), so we log it, run a short best-effort cleanup and EXIT with code 1. PM2
 * (deploy/ecosystem.config.js, autorestart + exponential backoff) brings the process back clean.
 * Previously the handlers only logged and the process kept running in an unknown state.
 *
 * unhandledRejection stays log-only: whatsapp-web.js / puppeteer emit many harmless ones, and
 * exiting on each would restart-loop the WhatsApp worker.
 *
 * Under Jest (NODE_ENV=test) nothing exits; Jest reports the error itself.
 */
'use strict';

const CLEANUP_TIMEOUT_MS = 5000;

/**
 * @param {string} name               process label for the log line
 * @param {object} [opts]
 * @param {() => Promise<void>|void} [opts.cleanup]   best-effort shutdown (e.g. close the browser)
 * @param {(code:number) => void} [opts.exit]           injectable for tests
 * @param {boolean} [opts.register=true]                false: return the handlers without installing them (tests)
 */
const installFatalHandlers = (name, { cleanup, exit, register = true } = {}) => {
    let handling = false;
    const doExit = exit || ((code) => process.exit(code));

    const onUncaught = async (err) => {
        console.error(`[FATAL] 💥 Uncaught exception in ${name}; exiting so the supervisor restarts it:`, err);
        if (process.env.NODE_ENV === 'test' && !exit) return;
        if (handling) return; // a second error during cleanup: the first exit is already on its way
        handling = true;
        if (!exit) process.exitCode = 1;
        if (cleanup) {
            try {
                await Promise.race([
                    Promise.resolve().then(cleanup),
                    new Promise((resolve) => setTimeout(resolve, CLEANUP_TIMEOUT_MS).unref()),
                ]);
            } catch (cleanupErr) {
                console.error(`[FATAL] cleanup failed in ${name}:`, cleanupErr && cleanupErr.message);
            }
        }
        doExit(1);
    };

    const onUnhandledRejection = (reason) => {
        console.error(`[CRITICAL] Unhandled rejection in ${name}:`, reason);
    };

    if (register) {
        process.on('uncaughtException', onUncaught);
        process.on('unhandledRejection', onUnhandledRejection);
    }
    return { onUncaught, onUnhandledRejection };
};

module.exports = { installFatalHandlers };
