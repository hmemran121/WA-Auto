/**
 * Photos and voice notes for the AI auto-reply (2026-12-03), against the test DB with a fake model:
 * chatAi.describeImage stores the description once, the AI conversation context includes transcripts and
 * photo descriptions, and the whole incoming path (socket -> handler -> auto-reply) answers a voice note.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { io: connect } = require('socket.io-client');
const app = require('../../server');
const db = require('../../db');
const aiService = require('../../ai-service');
const vectorService = require('../../vector-service');
const chatAi = require('../../core/messaging/chat-ai');
const { UPLOADS_DIR } = require('../../utils/uploads');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');

const N = '8801788000901';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const files = [];
let fakeAnswer = () => '';
let modelInputs = [];

const writeUpload = (name, content) => {
    const file = path.join(UPLOADS_DIR, `${Date.now()}-${name}`);
    fs.writeFileSync(file, content);
    files.push(file);
    return `/uploads/${path.basename(file)}`;
};
const addMsg = async (text, mediaPath, mediaType, metadata = null) => (await q(
    `INSERT INTO messages (number, text, status, type, media_path, media_type, metadata) VALUES ($1, $2, 'received', 'received', $3, $4, $5) RETURNING id`,
    [N, text, mediaPath, mediaType, metadata],
))[0].id;

const cleanup = async () => {
    await testQuery('DELETE FROM outgoing_queue WHERE chat_id = $1', [`${N}@c.us`]);
    await testQuery('DELETE FROM messages WHERE number = $1', [N]);
    await testQuery('DELETE FROM customers WHERE number = $1', [N]);
};

const spies = [];
beforeAll(async () => {
    await cleanup();
    spies.push(jest.spyOn(aiService, 'executeAITask').mockImplementation(async (task, fn) => {
        const model = {
            generateContent: async (input) => {
                modelInputs.push({ task, input });
                return { response: { text: () => fakeAnswer(task, input), usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } } };
            },
        };
        return (await fn(model)).finalOutput;
    }));
});
afterAll(async () => {
    spies.forEach((s) => s.mockRestore());
    files.forEach((f) => { try { fs.unlinkSync(f); } catch (e) { /* gone */ } });
    await cleanup();
});
beforeEach(() => { modelInputs = []; });

describe('chatAi.describeImage', () => {
    test('a photo is described once (stored in metadata), with the caption in the prompt', async () => {
        const id = await addMsg('এই মাছটি কি আছে?', writeUpload('fish.jpg', Buffer.from('fake-jpeg')), 'image/jpeg');
        fakeAnswer = () => 'সম্ভবত একটি বড় ইলিশ মাছ';
        const out = await chatAi.describeImage({ messageId: id, uploadsDir: UPLOADS_DIR, caption: 'এই মাছটি কি আছে?' });
        expect(out).toEqual({ id, number: N, description: 'সম্ভবত একটি বড় ইলিশ মাছ', cached: false });
        expect(modelInputs[0].task).toBe('image_describe');
        expect(modelInputs[0].input[0].inlineData).toEqual({ data: Buffer.from('fake-jpeg').toString('base64'), mimeType: 'image/jpeg' });
        expect(modelInputs[0].input[1].text).toContain('The customer wrote with the photo: "এই মাছটি কি আছে?"');
        expect((await q('SELECT metadata FROM messages WHERE id = $1', [id]))[0].metadata).toMatchObject({ image_description: 'সম্ভবত একটি বড় ইলিশ মাছ' });

        const again = await chatAi.describeImage({ messageId: id, uploadsDir: UPLOADS_DIR });
        expect(again.cached).toBe(true);
        expect(modelInputs).toHaveLength(1);
    });

    test('not a photo, a sticker, a missing file and an unknown message are refused', async () => {
        const text = await addMsg('just text', null, null);
        await expect(chatAi.describeImage({ messageId: text, uploadsDir: UPLOADS_DIR })).rejects.toThrow('This message is not a photo');
        const sticker = await addMsg('', writeUpload('s.webp', Buffer.from('x')), 'image/webp');
        await expect(chatAi.describeImage({ messageId: sticker, uploadsDir: UPLOADS_DIR })).rejects.toThrow('This message is not a photo');
        const missing = await addMsg('', '/uploads/b43-no-such-file.png', 'image/png');
        await expect(chatAi.describeImage({ messageId: missing, uploadsDir: UPLOADS_DIR })).rejects.toThrow('The photo file is missing');
        await expect(chatAi.describeImage({ messageId: -1, uploadsDir: UPLOADS_DIR })).rejects.toThrow('Message not found');
        expect(modelInputs).toHaveLength(0);
    });
});

describe('AI conversation context remembers photos and voice notes', () => {
    test('transcripts and photo descriptions are part of the context; unclear audio is left out', async () => {
        await testQuery('DELETE FROM messages WHERE number = $1', [N]);
        await addMsg('', '/uploads/v1.ogg', 'audio/ogg', JSON.stringify({ transcript: 'দুই কেজি ইলিশ' }));
        await addMsg('এটা?', '/uploads/p1.jpg', 'image/jpeg', JSON.stringify({ image_description: 'একটি রুই মাছ' }));
        await addMsg('hello', '/uploads/v2.ogg', 'audio/ogg', JSON.stringify({ transcript: 'আর চিংড়ি' }));
        await addMsg('', '/uploads/v3.ogg', 'audio/ogg', JSON.stringify({ transcript: '[অস্পষ্ট]' }));
        const ctx = await db.getEnhancedConversationContext(N, 10);
        expect(ctx.fullContext).toBe('Customer: দুই কেজি ইলিশ\nCustomer: [ছবি: একটি রুই মাছ] এটা?\nCustomer: hello [voice: আর চিংড়ি]\nCustomer: ');
        expect(await db.getConversationContext(N, 2)).toBe('Customer: hello [voice: আর চিংড়ি]\nCustomer: ');
    });
});

describe('incoming voice note -> AI reply (socket to outbox)', () => {
    let worker;
    beforeAll(async () => {
        await new Promise((resolve) => app.httpServer.listen(0, '127.0.0.1', resolve));
        const url = `http://127.0.0.1:${app.httpServer.address().port}`;
        worker = await new Promise((resolve, reject) => {
            const s = connect(url, { reconnection: false, forceNew: true, auth: { serviceToken: getServiceToken() } });
            s.once('connect', () => resolve(s));
            s.once('connect_error', reject);
        });
    });
    afterAll(async () => {
        if (worker) worker.close();
        await new Promise((resolve) => app.io.close(() => resolve()));
    });

    test('a voice note without text is transcribed, answered, and the transcript reaches the chat', async () => {
        const local = [
            jest.spyOn(db, 'getBusinessProfile').mockResolvedValue({ ai_auto_reply_enabled: 'true', company_name: 'Test Shop' }),
            jest.spyOn(vectorService, 'getUnifiedContextWithEmb').mockResolvedValue('[CATALOG] ইলিশ ১২০০ টাকা/কেজি'),
            jest.spyOn(aiService, 'generateAutoReply').mockResolvedValue({ reply: 'জি, দুই কেজি ইলিশ আছে।', handover: false, action: null }),
        ];
        fakeAnswer = (task) => (task === 'voice_transcribe' ? 'দুই কেজি ইলিশ আছে?' : '');
        const queued = new Promise((resolve) => {
            local.push(jest.spyOn(db, 'addOutgoingQueue').mockImplementation(async (chatId, text) => { resolve({ chatId, text }); }));
        });
        try {
            worker.emit('service_new_message', {
                from: `${N}@c.us`, text: '', whatsappId: 'false_b43_voice_1', notifyName: 'Voice Tester',
                media: { mimetype: 'audio/ogg; codecs=opus', data: Buffer.from('OggS-fake').toString('base64') },
            });
            const out = await Promise.race([queued, new Promise((r) => setTimeout(() => r(null), 8000))]);
            expect(out).toEqual({ chatId: `${N}@c.us`, text: 'জি, দুই কেজি ইলিশ আছে।' });
            expect(aiService.generateAutoReply.mock.calls[0][0].userMessage).toBe('দুই কেজি ইলিশ আছে?');
            const row = (await q("SELECT media_path, metadata FROM messages WHERE whatsapp_id = 'false_b43_voice_1'"))[0];
            expect(row.metadata).toMatchObject({ transcript: 'দুই কেজি ইলিশ আছে?' });
            files.push(path.join(UPLOADS_DIR, path.basename(row.media_path)));
        } finally {
            local.forEach((s) => s.mockRestore());
        }
    });
});
