const db = require('../../db');
const phoneFormatter = require('../../utils/phoneFormatter');
const messageStore = require('../../core/messaging/message-store');

describe('WhatsApp Real-Time ACK & History Loading Pipeline', () => {
    const testNumber = '01999999999';
    const canonicalNumber = '8801999999999';
    const tempWaId = `WA_SENT_${Date.now()}`;
    const realWaId = `true_${canonicalNumber}@c.us_3EB0TEST_${Date.now()}`;

    afterAll(async () => {
        try {
            const { query } = require('../../core/database/db-pg');
            await query("DELETE FROM messages WHERE number = '8801999999999'");
            await query("DELETE FROM customers WHERE number = '8801999999999'");
        } catch (e) {}
    });

    test('1. phoneFormatter canonicalizes local Bangladeshi number to international format', () => {
        const formatted = phoneFormatter.formatNumber(testNumber);
        expect(formatted).toBe(canonicalNumber);
    });

    test('2. db.addMessage saves initial message with temporary ID and status sent', async () => {
        const timestamp = new Date().toISOString();
        const res = await db.addMessage(testNumber, 'Hello QA Test Message', timestamp, 'sent', 'sent', tempWaId);
        expect(res).toBeDefined();
        expect(res.id).toBeGreaterThan(0);

        const history = await db.getChatHistory(canonicalNumber, null, 10);
        const saved = history.find(m => m.whatsappId === tempWaId);
        expect(saved).toBeDefined();
        expect(saved.status).toBe('sent');
        expect(saved.ack).toBe(1);
    });

    // Phase A-7: tests 3, 4 and 6 used to assert the old heuristics (bind a real id to the latest
    // temp row of that number; update status by LIKE '%stanza%'; fall back to the latest row of the
    // recipient). Those heuristics mis-bound ids and lost messages; they were replaced by
    // order-independent upserts keyed by the exact WhatsApp id (core/messaging/message-store.js).
    test('3. a real WhatsApp id is adopted by the synthetic-id row of the same send (same number + text)', async () => {
        const row = await messageStore.upsertSentMessage({ whatsappId: realWaId, number: canonicalNumber, text: 'Hello QA Test Message' });
        expect(row.inserted).toBe(false); // the existing WA_SENT_ row was adopted, not duplicated

        const history = await db.getChatHistory(canonicalNumber, null, 10);
        expect(history.find(m => m.whatsappId === realWaId)).toBeDefined();
        expect(history.find(m => m.whatsappId === tempWaId)).toBeUndefined();
    });

    test('4. db.updateMessageStatus matches the exact id only and never moves status backwards', async () => {
        const shortStanza = realWaId.split('_').pop();
        expect((await db.updateMessageStatus(shortStanza, 'delivered')).changes).toBe(0); // no LIKE matching

        expect((await db.updateMessageStatus(realWaId, 'read')).changes).toBe(1);
        expect((await db.updateMessageStatus(realWaId, 'delivered')).changes).toBe(0); // late, out-of-order ACK

        const history = await db.getChatHistory(canonicalNumber, null, 10);
        const msg = history.find(m => m.whatsappId === realWaId);
        expect(msg.status).toBe('read');
        expect(msg.ack).toBe(3);
    });

    test('5. db.addMessage advances existing status from sent to read when history sync arrives', async () => {
        const syncWaId = `true_${canonicalNumber}@c.us_3EB0SYNC_${Date.now()}`;

        // Add as sent
        await db.addMessage(canonicalNumber, 'Sync Test Message', new Date().toISOString(), 'sent', 'sent', syncWaId);

        // Add same whatsappId with status 'read' (simulating history load)
        await db.addMessage(canonicalNumber, 'Sync Test Message', new Date().toISOString(), 'read', 'sent', syncWaId);

        const history = await db.getChatHistory(canonicalNumber, null, 10);
        const syncedMsg = history.find(m => m.whatsappId === syncWaId);
        expect(syncedMsg).toBeDefined();
        expect(syncedMsg.status).toBe('read');
        expect(syncedMsg.ack).toBe(3);
    });

    test('6. an ACK for an unknown id is buffered (never applied to some other row) and lands when the row appears', async () => {
        const unrelatedTempId = `WA_SENT_UNLINKED_${Date.now()}`;
        const finalRealId = `true_${canonicalNumber}@c.us_3EB0FINAL_${Date.now()}`;
        await db.addMessage(canonicalNumber, 'Unrelated older message', new Date().toISOString(), 'sent', 'sent', unrelatedTempId);

        const ack = await messageStore.applyAck(finalRealId, 3);
        expect(ack.buffered).toBe(true);

        let history = await db.getChatHistory(canonicalNumber, null, 10);
        expect(history.find(m => m.whatsappId === unrelatedTempId).status).toBe('sent'); // untouched

        await messageStore.upsertSentMessage({ whatsappId: finalRealId, number: canonicalNumber, text: 'The real new message' });
        history = await db.getChatHistory(canonicalNumber, null, 10);
        const finalMsg = history.find(m => m.whatsappId === finalRealId);
        expect(finalMsg.status).toBe('read');
        expect(finalMsg.ack).toBe(3);
    });
});
