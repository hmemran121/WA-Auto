const db = require('../../db');
const phoneFormatter = require('../../utils/phoneFormatter');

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

    test('3. db.bindRealWhatsAppId binds real WhatsApp ID to temporary sent message', async () => {
        const bound = await db.bindRealWhatsAppId(canonicalNumber, 'Hello QA Test Message', realWaId);
        expect(bound).toBeDefined();
        expect(bound.temp_whatsapp_id).toBe(tempWaId);

        const history = await db.getChatHistory(canonicalNumber, null, 10);
        const updated = history.find(m => m.whatsappId === realWaId);
        expect(updated).toBeDefined();
        expect(updated.id).toBe(bound.id);
    });

    test('4. db.updateMessageStatus updates status to delivered and read using stanza ID', async () => {
        const shortStanza = realWaId.split('_').pop();
        
        // Update to delivered
        const delRes = await db.updateMessageStatus(shortStanza, 'delivered');
        expect(delRes.changes).toBeGreaterThan(0);

        let history = await db.getChatHistory(canonicalNumber, null, 10);
        let msg = history.find(m => m.whatsappId === realWaId);
        expect(msg.status).toBe('delivered');
        expect(msg.ack).toBe(2);

        // Update to read
        const readRes = await db.updateMessageStatus(realWaId, 'read');
        expect(readRes.changes).toBeGreaterThan(0);

        history = await db.getChatHistory(canonicalNumber, null, 10);
        msg = history.find(m => m.whatsappId === realWaId);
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

    test('6. db.updateRecentSentStatusByRecipient resolves unlinked sent message on ACK arrival', async () => {
        const unlinkedTempId = `WA_SENT_UNLINKED_${Date.now()}`;
        const finalRealId = `true_${canonicalNumber}@c.us_3EB0FINAL_${Date.now()}`;
        
        await db.addMessage(canonicalNumber, 'Unlinked Test Message', new Date().toISOString(), 'sent', 'sent', unlinkedTempId);

        const fallbackRes = await db.updateRecentSentStatusByRecipient(canonicalNumber, finalRealId, 'read');
        expect(fallbackRes.changes).toBeGreaterThan(0);

        const history = await db.getChatHistory(canonicalNumber, null, 10);
        const finalMsg = history.find(m => m.whatsappId === finalRealId);
        expect(finalMsg).toBeDefined();
        expect(finalMsg.status).toBe('read');
        expect(finalMsg.ack).toBe(3);
    });
});

