'use strict';
/**
 * Socket.io hub handlers: WhatsApp status: initial status + DB sync on connect, status / account info from the worker, disconnect.
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */
const hubState = require('../hub-state');
const hub = hubState.state;

/**
 * What a browser gets about a running job after a reload: a summary, not target_data (every recipient's details)
 * or the payload. pause_reason (F7) says why the scheduler paused it, null when it did not.
 */
const summarizeExecution = ({ target_data, payload, ...exe }) => ({
    ...exe,
    title: payload && (payload.title || payload.name) || null,
    message: payload && payload.message || null,
    pause_reason: payload && payload.pause_reason || null,
});

module.exports = function register(socket, ctx) {
    const { INBOX_COOLDOWN_MS, db, emitToService, io, requestInboxSync } = ctx;

    // Initial status for Dashboard and all new clients
    socket.emit('status_update', hub.waStatus);
    if (hub.waStatus.state === 'qr' && hub.waStatus.data) socket.emit('qr', hub.waStatus.data);

    // Initial DB-backed sync runs in the BACKGROUND. It used to be awaited before any socket.on()
    // below was registered, so events a client sent right after connecting (e.g. the worker's first
    // service_status_update after a reconnect) were silently dropped while these queries ran.
    (async () => {
        // Emit active persistent executions for Floating Controller
        try {
            const actives = await db.getActiveExecutions();
            if (actives.length > 0) {
                // Summary only: target_data (every recipient's details) used to go to every browser
                socket.emit('active_executions_sync', actives.map(summarizeExecution));
            }
        } catch (e) { }

        // Professional Auto-Connect Sync: Fetch last known account from DB
        try {
            const account = await db.getConnectedAccount();
            if (account) {
                // Merge account info into status if it's missing but we have it in DB
                if (!hub.waStatus.accountInfo && (hub.waStatus.state === 'ready' || hub.waStatus.state === 'authenticated')) {
                    hub.waStatus.accountInfo = account;
                    socket.emit('status_update', hub.waStatus);
                }
            }
        } catch (e) { }
    })();

    // Manual status request
    socket.on('get_status', () => {
        socket.emit('status_update', hub.waStatus);
        if (hub.waStatus.state === 'qr' && hub.waStatus.data) socket.emit('qr', hub.waStatus.data);
    });

    // --- FROM WA-SERVICE ---
    socket.on('service_account_info', async (data) => {
        console.log(`[Hub] Received Account Info: ${data.name} (${data.number})`);
        hub.waStatus.accountInfo = data;
        try {
            await db.updateConnectedAccount(data);
        } catch (err) {
            console.error('[Hub] DB Error saving account info:', err.message);
        }
        io.emit('status_update', hub.waStatus);
    });

    socket.on('service_status_update', (data) => {
        socket.isWaService = true;
        if (data.state !== hub.lastLoggedServiceState) {
            console.log(`[Hub] Service Status Update: ${data.state}`);
            hub.lastLoggedServiceState = data.state;
        }

        // Preserve accountInfo if not provided in the update
        const currentAccount = hub.waStatus.accountInfo;
        hubState.setWaStatus({ ...data });
        if (!hub.waStatus.accountInfo) hub.waStatus.accountInfo = currentAccount;

        if (data.state === 'error' || data.state === 'auth_failure') {
            // 'auth_failure' = the stored session was rejected (expired/invalid): carry the reason
            // so the UI can explain it and offer "clear session + re-link" instead of a generic error.
            hub.waStatus.error = data.data || (data.state === 'auth_failure' ? 'Session no longer valid' : 'Unknown Service Error');
        } else {
            hub.waStatus.error = null;
        }

        io.emit('status_update', hub.waStatus);
        if (data.state === 'qr') io.emit('qr', data.data);
        if (data.state === 'ready') {
            emitToService(io, 'service_list_sources', {});
            io.emit('ready');
            setTimeout(() => {
                if (Date.now() - hub.inboxRequestAt < 15000 || Date.now() - hub.inboxCompletedAt < INBOX_COOLDOWN_MS) return; // already asked / just synced
                console.log('[Hub] ⚡ WhatsApp ready: syncing the inbox thread index...');
                requestInboxSync(false);
            }, 2000);
        }
    });

    socket.on('disconnect', () => {
        console.log('Socket Client disconnected:', socket.id);
        if (socket.isWaService) {
            // The worker reconnects on its own (socket.io auto-reconnect + state queue). We intentionally
            // do NOT flip the hub to 'disconnected' here: that would flicker the UI every hub restart,
            // and the worker's next service_status_update is the source of truth.
            console.log('[Hub] WA-Service socket closed. Waiting for heartbeat/reconnect...');
        }
    });
};

module.exports.summarizeExecution = summarizeExecution;
