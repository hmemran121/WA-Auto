/**
 * B-4.3 messages domain, part 2 (tests first): message read/write functions of db.js, written against
 * the adapter versions and kept green after the port to core/repositories/messages.js.
 * Today's quirks are pinned on purpose (see the comments); fixing them is separate work.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const N = '8801788000801';
const N2 = '8801788000802';
const N3 = '8801788000803';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const msgRow = async (id) => (await q('SELECT * FROM messages WHERE id = $1', [id]))[0];
const at = (min) => new Date(Date.UTC(2026, 0, 2, 10, min)).toISOString();

const cleanup = async () => {
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [[N, N2, N3]]);
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [[N, N2, N3]]);
};
beforeAll(cleanup);
afterAll(cleanup);

describe('addMessage', () => {
    test('empty messages, groups and non-numbers are skipped', async () => {
        expect(await db.addMessage(N, '   ', at(0), 'received', 'received')).toEqual({ id: null, skipped: true });
        expect(await db.addMessage('120363400000000777', 'hi', at(0), 'received', 'received')).toEqual({ id: null, skipped: true });
        expect(await db.addMessage('12', 'hi', at(0), 'received', 'received')).toEqual({ id: null, skipped: true });
        expect(await q('SELECT id FROM messages WHERE number = $1', [N])).toEqual([]);
    });

    test('stores the message with the formatted number, creates the customer, resolves { id }', async () => {
        const out = await db.addMessage(`0${N.slice(3)}`, 'hello', at(1), 'received', 'received', 'false_b43m_1', null, null, null, 'quoted', '{"k":1}', null);
        expect(Object.keys(out)).toEqual(['id']);
        const row = await msgRow(out.id);
        expect(row).toMatchObject({ number: N, text: 'hello', status: 'received', type: 'received', whatsapp_id: 'false_b43m_1', quoted_msg_body: 'quoted', chat_kind: 'direct' });
        expect(row.timestamp.toISOString()).toBe(at(1));
        expect((await q('SELECT name FROM customers WHERE number = $1', [N]))[0].name).toBe('Unknown');
        const media = await db.addMessage(N, null, at(2), 'received', 'received', 'false_b43m_2', '/uploads/p.jpg', 'image/jpeg');
        expect(await msgRow(media.id)).toMatchObject({ text: null, media_path: '/uploads/p.jpg', media_type: 'image/jpeg' });
    });

    test('a known WhatsApp id returns the stored row; read / delivered replace the status (even read -> delivered, as today)', async () => {
        const first = await db.addMessage(N, 'sent text', at(3), 'sent', 'sent', 'true_b43m_3');
        expect(await db.addMessage(N, 'sent text', at(3), 'read', 'sent', 'true_b43m_3')).toEqual({ id: first.id, status: 'sent' });
        expect((await msgRow(first.id)).status).toBe('read');
        expect(await db.addMessage(N, 'sent text', at(3), 'sent', 'sent', 'true_b43m_3')).toEqual({ id: first.id, status: 'read' });
        expect((await msgRow(first.id)).status).toBe('read');
        await db.addMessage(N, 'sent text', at(3), 'delivered', 'sent', 'true_b43m_3');
        expect((await msgRow(first.id)).status).toBe('delivered');
        expect((await q('SELECT count(*)::int AS n FROM messages WHERE whatsapp_id = $1', ['true_b43m_3']))[0].n).toBe(1);
    });

    test('a temporary offline send (WA_SENT_ / no id) gets the real id of the same text', async () => {
        const temp = await db.addMessage(N, 'offline send', at(4), 'pending', 'sent', 'WA_SENT_b43');
        const linked = await db.addMessage(N, 'offline send', at(4), 'sent', 'sent', 'true_b43m_real');
        expect(linked).toEqual({ id: temp.id, status: 'sent' });
        expect(await msgRow(temp.id)).toMatchObject({ whatsapp_id: 'true_b43m_real', status: 'sent' });
        const noId = await db.addMessage(N, 'no id yet', at(5), 'pending', 'sent');
        expect(await db.addMessage(N, 'no id yet', at(5), null, 'sent', 'true_b43m_6')).toEqual({ id: noId.id, status: 'pending' });
        expect((await msgRow(noId.id)).whatsapp_id).toBe('true_b43m_6');
    });
});

describe('reading', () => {
    beforeAll(async () => {
        await testQuery("INSERT INTO customers (name, number) VALUES ('Second', $1) ON CONFLICT DO NOTHING", [N2]);
        const add = (text, min, status, type, wid, extra = {}) => testQuery(
            `INSERT INTO messages (number, text, "timestamp", status, type, whatsapp_id, media_type, metadata) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
            [N2, text, at(min), status, type, wid, extra.mediaType || null, extra.metadata || null]);
        await add('one', 10, 'received', 'received', 'false_b43r_1');
        await add('two', 11, 'read', 'sent', 'true_b43r_2');
        await add('three', 12, 'delivered', 'sent', 'true_b43r_3', { mediaType: 'image/jpeg' });
        await add('four', 13, 'error: not on WhatsApp', 'sent', 'true_b43r_4');
        await add('five', 14, 'failed', 'sent', 'true_b43r_5', { metadata: JSON.stringify({ error: 'timeout' }) });
        await add('six', 15, 'played', 'received', 'false_b43r_6');
        await add('', 16, 'received', 'received', 'false_b43r_empty'); // never shown
        await add('dup', 17, 'sent', 'sent', 'WA_SENT_b43dup');
        await add('dup', 17, 'sent', 'sent', null); // same text and 3-second slot: shown once
    });

    test('getChatHistory: oldest first, empty rows hidden, ack / sendError mapped, duplicates folded', async () => {
        const rows = await db.getChatHistory(N2);
        expect(rows.map((r) => [r.text, r.ack, r.sendError])).toEqual([
            ['one', 1, null], ['two', 3, null], ['three', 2, null], ['four', -1, 'not on WhatsApp'],
            ['five', -1, 'timeout'], ['six', 4, null], ['dup', 1, null],
        ]);
        expect(rows[0]).toMatchObject({ whatsappId: 'false_b43r_1', number: N2, contactName: 'Second', quotedmsg: null, sender_customer_name: null });
    });

    test('getChatHistory pages backwards from an id or a WhatsApp id', async () => {
        const all = await db.getChatHistory(N2);
        const four = all.find((r) => r.text === 'four');
        expect((await db.getChatHistory(N2, four.id, 2)).map((r) => r.text)).toEqual(['two', 'three']);
        expect((await db.getChatHistory(N2, 'true_b43r_4', 2)).map((r) => r.text)).toEqual(['two', 'three']);
        // unknown anchor = newest page; the limit applies before duplicates are folded (3 rows -> 2 shown)
        expect((await db.getChatHistory(N2, 'unknown_id', 3)).map((r) => r.text)).toEqual(['six', 'dup']);
        expect((await db.getChatHistory(`0${N2.slice(3)}`, null, 1)).map((r) => r.text)).toEqual(['dup']);
    });

    test('getMessages: newest 500 with the same mapping', async () => {
        const rows = (await db.getMessages()).filter((r) => r.number === N2);
        expect(rows.map((r) => r.text).slice(0, 3)).toEqual(['dup', 'dup', '']);
        expect(rows.find((r) => r.text === 'four')).toMatchObject({ ack: -1, sendError: 'not on WhatsApp', contactName: 'Second', whatsappId: 'true_b43r_4' });
    });

    test('getMessagesPaginated: filters, count as a string, page and limit as numbers', async () => {
        const out = await db.getMessagesPaginated({ page: '1', limit: 2, status: 'read', dateFrom: at(0), dateTo: at(59) });
        expect(out).toMatchObject({ total: expect.any(String), page: 1, limit: 2 });
        const ours = (await db.getMessagesPaginated({ limit: 500, dateFrom: at(10), dateTo: at(17) })).data.filter((r) => r.number === N2);
        expect(ours.map((r) => r.text)).toEqual(['dup', 'dup', '', 'six', 'five', 'four', 'three', 'two', 'one']);
        expect(ours[0]).toMatchObject({ contactname: 'Second', quotedmsg: null });
        const replied = (await db.getMessagesPaginated({ limit: 500, status: 'replied', dateFrom: at(10), dateTo: at(17) })).data.filter((r) => r.number === N2);
        expect(replied.map((r) => r.text)).toEqual(['', 'six', 'one']);
        const images = (await db.getMessagesPaginated({ limit: 500, mediaType: 'image/jpeg', dateFrom: at(10), dateTo: at(17) })).data;
        expect(images.map((r) => r.text)).toEqual(['three']);
        const text = (await db.getMessagesPaginated({ limit: 500, mediaType: 'text', dateFrom: at(10), dateTo: at(17) })).data.filter((r) => r.number === N2);
        expect(text).toHaveLength(8);
        const page2 = await db.getMessagesPaginated({ page: 2, limit: 3, dateFrom: at(10), dateTo: at(17) });
        expect(page2.data.filter((r) => r.number === N2).map((r) => r.text)).toEqual(['six', 'five', 'four']);
        // search wraps the term as '% term% ' (with spaces), so plain words inside a text do not match
        expect((await db.getMessagesPaginated({ limit: 500, search: 'four' })).data.filter((r) => r.number === N2)).toEqual([]);
    });

    test('updateMessageReaction and getMessageById', async () => {
        expect(await db.updateMessageReaction('true_b43r_2', '👍')).toEqual({ changes: 1 });
        expect(await db.updateMessageReaction('none', '👍')).toEqual({ changes: 0 });
        const id = (await q("SELECT id FROM messages WHERE whatsapp_id = 'true_b43r_2'"))[0].id;
        expect(await db.getMessageById(id)).toMatchObject({ id, reaction: '👍', text: 'two' });
        expect(await db.getMessageById(-1)).toBeNull();
    });

    test('getMessageByWhatsappId and getLatestRealWhatsappIdBefore (chat history paging, B-4.4)', async () => {
        const ins = async (wa, min) => (await q(
            "INSERT INTO messages (number, text, timestamp, status, type, whatsapp_id) VALUES ($1, 'h', $2, 'sent', 'sent', $3) RETURNING id",
            [N3, at(40 + min), wa],
        ))[0].id;
        const real1 = await ins('true_b44h_1', 0);
        await ins('true_b44h_2', 2);
        await ins('WA_SENT_b44h_3', 3);
        const nullWa = await ins(null, 4);
        expect(await db.getMessageByWhatsappId('true_b44h_1')).toMatchObject({ id: real1, number: N3, whatsapp_id: 'true_b44h_1' });
        expect(await db.getMessageByWhatsappId('missing_b44h')).toBeNull();

        // newest real id at or before the time: placeholders and rows without an id are skipped
        expect(await db.getLatestRealWhatsappIdBefore(N3, at(44))).toEqual({ whatsapp_id: 'true_b44h_2', timestamp: new Date(at(42)) });
        expect(await db.getLatestRealWhatsappIdBefore(N3, at(41))).toEqual({ whatsapp_id: 'true_b44h_1', timestamp: new Date(at(40)) });
        expect(await db.getLatestRealWhatsappIdBefore(N3, at(30))).toBeNull();
        // another chat never gets this chat's ids
        expect((await db.getLatestRealWhatsappIdBefore(N, at(44)))?.whatsapp_id).not.toMatch(/b44h/);
        await q('DELETE FROM messages WHERE whatsapp_id LIKE $1 OR id = $2', ['%b44h%', nullWa]);
    });
});

describe('AI context', () => {
    test('getConversationContext: oldest first, AI lines trimmed to 140 chars and without the INTEL block', async () => {
        await testQuery("INSERT INTO messages (number, text, status, type) VALUES ($1, 'question', 'received', 'received')", [N]);
        await testQuery("INSERT INTO messages (number, text, status, type) VALUES ($1, $2, 'sent', 'sent')", [N, `${'x'.repeat(150)} [INTEL: {"a":1}]`]);
        const ctx = await db.getConversationContext(`0${N.slice(3)}`, 2);
        expect(ctx).toBe(`Customer: question\nAI: ${'x'.repeat(137)}...`);
    });

    test('getEnhancedConversationContext: stored summary + raw history', async () => {
        const plain = await db.getEnhancedConversationContext(N, 2);
        expect(plain).toEqual({ fullContext: `Customer: question\nAI: ${'x'.repeat(150)} [INTEL: {"a":1}]`, currentSummary: '', rawCount: 2 });
        await testQuery("UPDATE customers SET ai_memory_summary = 'likes hilsa' WHERE number = $1", [N]);
        const withSummary = await db.getEnhancedConversationContext(N, 1);
        expect(withSummary.fullContext).toBe(`[PREVIOUS SUMMARY: likes hilsa]\n---\nAI: ${'x'.repeat(150)} [INTEL: {"a":1}]`);
        expect(withSummary).toMatchObject({ currentSummary: 'likes hilsa', rawCount: 1 });
        expect(await db.getEnhancedConversationContext('8801788000899')).toEqual({ fullContext: '', currentSummary: '', rawCount: 0 });
    });
});
