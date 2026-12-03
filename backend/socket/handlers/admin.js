'use strict';
/**
 * Socket.io hub handlers: Admin commands: restart the WhatsApp session, contact sync, WhatsApp sources refresh, direct chat inspector.
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */
const { state: hub } = require('../hub-state');

module.exports = function register(socket, ctx) {
    const { cancelledProcesses, db, emitToService, io, sourceRefreshWaiters, waSources } = ctx;

    socket.on('restart-service', async (data) => {
        console.log('[Hub] Requesting WA-Service restart. Data:', data);
        if (data.clearSession) {
            try { await db.clearConnectedAccount(); } catch (e) { }
            hub.waStatus.accountInfo = null;
        }
        emitToService(io, 'service_restart', data);
    });

    // "Log out of WhatsApp on the device": the worker unlinks the session and clears its auth data.
    // Forgetting the DB account mirrors clearSession, so the next link starts from a clean slate.
    socket.on('wa-logout', async () => {
        console.log('[Hub] Requesting WhatsApp device logout.');
        try { await db.clearConnectedAccount(); } catch (e) { }
        hub.waStatus.accountInfo = null;
        hub.waStatus.state = 'initial';
        io.emit('status_update', hub.waStatus);
        emitToService(io, 'service_wa_logout', {});
    });

    // --- SYNC HUB ---
    socket.on('sync-contacts', (data) => {
        const mode = data?.mode || 'all';
        const groupId = data?.groupId;
        console.log(`[Hub] Requesting ${mode} contact sync from service${groupId ? ` for group ${groupId}` : ''}`);
        emitToService(io, 'service_sync_contacts', { mode, groupId });
    });

    socket.on('service_contacts_sync_result', async (data) => {
        if (!data.success) {
            io.emit('process_end', { status: 'failed', message: `Sync failed: ${data.error}` });
            return console.error('[Hub] Contact sync failed:', data.error);
        }

        const processId = `sync_${Date.now()}`;
        cancelledProcesses.delete(processId);
        io.emit('process_start', { id: processId, title: 'Syncing Contacts', total: data.contacts.length * 2 });

        console.log(`[Hub] Received ${data.contacts.length} contacts for sync`);

        try {
            const totalFetched = data.contacts.length;
            for (let i = 0; i < data.contacts.length; i++) {
                if (cancelledProcesses.has(processId)) {
                    cancelledProcesses.delete(processId);
                    io.emit('process_end', { status: 'failed', message: 'Sync cancelled by user.' });
                    return;
                }

                const contact = data.contacts[i];
                const result = await db.syncCustomer(contact.name, contact.number);
                if (data.groupId && result.id) {
                    await db.addContactToGroup(result.id, data.groupId);
                }

                // Emit progress (Saving Phase: N+1 to 2N)
                io.emit('process_update', {
                    message: `Saving: ${contact.name} 💾`,
                    type: 'success',
                    current: totalFetched + i + 1
                });
            }
            io.emit('sync_status', { type: 'contacts', success: true, count: data.contacts.length });
            io.emit('process_end', { status: 'completed', message: `Successfully synced and saved ${data.contacts.length} contacts!` });
        } catch (err) {
            console.error('[Hub] Contact DB sync error:', err);
            io.emit('process_end', { status: 'failed', message: `DB Sync failed: ${err.message}` });
        }
    });

    socket.on('service_sources_result', async (data) => {
        try {
            const added = await waSources.upsertSeen((data && data.sources) || []);
            if (added) console.log(`[Hub] WhatsApp sources: ${added} new group(s)/channel(s) registered (switched OFF).`);
            io.emit('wa_sources_changed');
        } catch (e) {
            console.error('[Hub] Could not store WhatsApp sources:', e.message);
        } finally {
            sourceRefreshWaiters.forEach((done) => done());
            sourceRefreshWaiters.clear();
        }
    });

    // --- Direct Chat Inspector Relay ---
    socket.on('direct_inspect_chat', (data) => emitToService(io, 'service_direct_inspect_chat', data));

    // Debug inspection output only goes to SuperAdmins (the request side is superadmin-only too)
    socket.on('service_direct_inspect_chat_result', (data) => io.to('role:superadmin').emit('direct_inspect_chat_result', data));
};
