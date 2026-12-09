'use strict';
// Outbox dispatcher: sends queued outgoing messages to the WhatsApp worker every 4 s.
// Moved out of server.js unchanged (Phase B-5.2). Started by workers/index.js (never under NODE_ENV=test).
const { state: hub } = require('../socket/hub-state');
const { isWhatsAppSystemId } = require('../core/messaging/system-senders');

const start = ({ db, io, emitToService, phoneFormatter, parseJson }) => {
    // ── Enterprise Outbox Dispatcher (Background Worker) ────────────────
    const startOutboxWorker = () => {
        console.log('[Outbox] Starting Background Dispatcher...');
        
        // Recovery: On startup, reset any 'sending' status messages to 'pending'
        db.resetStaleOutbox().then(res => {
            if (res && res.changes > 0) console.log(`[Outbox] 🩹 Recovered ${res.changes} stalled messages.`);
        }).catch(e => console.error('[Outbox] Recovery failed:', e));

        let isDispatching = false; // Mutex to strictly prevent overlapping ticks and duplicate sends

        setInterval(async () => {
            // Concurrency Guard: Only dispatch if service is READY and worker is not already running
            if (isDispatching) return;
            if (hub.waStatus.state !== 'ready') return;

            isDispatching = true;
            try {
                // Periodic Recovery: Reset any messages stuck in 'sending' for > 3 minutes (e.g. if connection dropped)
                try { await db.resetStaleOutbox(3); } catch (recErr) {}

                const pending = await db.getPendingFromOutbox(5); // Process in small batches
                if (!pending || pending.length === 0) return;

                console.log(`[Outbox] 📦 Dispatching batch of ${pending.length} pending messages...`);

                for (const item of pending) {
                    // --- SANITY CHECK: MALFORMED JID GUARD ---
                    if (!item.chat_id || item.chat_id === '@c.us' || item.chat_id === '@g.us') {
                        console.warn(`[Outbox] ⚠️ Skipping malformed entry ${item.id}: Invalid chat_id='${item.chat_id}'`);
                        await db.updateOutboxStatus(item.id, 'failed', 'Malformed Chat ID (Empty Number)', true);
                        continue;
                    }
                    // F8 (2026-12-09): never send to a WhatsApp system account (an AI reply went to 0@c.us)
                    if (isWhatsAppSystemId(item.chat_id)) {
                        console.warn(`[Outbox] ⚠️ Not sending entry ${item.id} to a WhatsApp system account (${item.chat_id}).`);
                        await db.updateOutboxStatus(item.id, 'failed', 'WhatsApp system account: never sent', true);
                        continue;
                    }

                    // Atomic CAS: Mark as sending to prevent duplicate dispatch in next interval
                    await db.updateOutboxStatus(item.id, 'sending');

                    const mediaPayload = item.media_payload ? parseJson(item.media_payload) : null;
                    // jsonb: PostgreSQL returns an object (JSON.parse(object) threw on every item, so nothing
                    // queued was ever sent); parseJson also accepts legacy JSON text
                    const options = item.options ? parseJson(item.options, {}) : {};
                    const metadata = item.metadata ? parseJson(item.metadata) : {};

                    let targetChatId = item.chat_id;
                    if (phoneFormatter.isLid(targetChatId)) {
                        const pureDigits = targetChatId.split('@')[0].replace(/[^\d]/g, '');
                        targetChatId = `${pureDigits}@lid`;
                    }

                    emitToService(io, 'service_send_message', {
                        chatId: targetChatId,
                        text: item.text,
                        mediaPath: mediaPayload?.url || null,
                        mediaType: mediaPayload?.type || null,
                        options: options,
                        queueId: item.id, // THE ANCHOR: Service MUST return this
                        sentVia: metadata.isSystemMemo ? 'system' : (metadata.sent_via || 'ai'),
                        to: metadata.customer_number || item.chat_id.split('@')[0],
                        contactName: metadata.contactName || 'Customer'
                    });

                    // Anti-Ban & Puppeteer stability gap (1.2s delay between outbox items to prevent DOM clashes)
                    await new Promise(r => setTimeout(r, 1200));
                }
            } catch (err) {
                console.error('[Outbox Worker Error]', err);
            } finally {
                isDispatching = false;
            }
        }, 4000); // Check every 4 seconds
    };

    startOutboxWorker();
};

module.exports = { start };
