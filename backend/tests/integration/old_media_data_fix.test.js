/**
 * Old data fix (after the WhatsApp Web id change):
 *  - media that failed to download when it arrived is stored as a placeholder (media_type, no file);
 *  - staff can re-download it through the worker (POST /api/messages/:id/download-media);
 *  - the message_id_cleanup migration removes bare-id duplicates and moves sent messages that were
 *    filed under the account's own number back to their real chat.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { testQuery, assertOnTestDb } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const { pool } = require('../../core/database/db-pg');
const { UPLOADS_DIR } = require('../../utils/uploads');

const { httpServer, io } = app;
const CUSTOMER = '8801788000077';
const OWN = '8801788000099';
const PEER = '8801788000088';

let url;
let worker;
let operator;
let accountant;
const sockets = [];
const createdFiles = [];
let workerReply = null; // (data) => reply payload for service_download_media
const downloadRequests = [];

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const waitFor = async (fn, ms = 3000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
    }
    return fn();
};
const insertMsg = async (fields) => {
    const r = await testQuery(
        `INSERT INTO messages (number, text, type, status, whatsapp_id, media_path, media_type)
         VALUES ($1, $2, $3, $3, $4, $5, $6) RETURNING id`,
        [fields.number, fields.text || '', fields.type || 'received', fields.whatsappId || null, fields.mediaPath || null, fields.mediaType || null]
    );
    return r.rows[0].id;
};

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery('DELETE FROM messages WHERE number IN ($1, $2, $3)', [CUSTOMER, OWN, PEER]);

    worker = await open({ serviceToken: getServiceToken() });
    worker.on('service_download_media', (d) => {
        downloadRequests.push(d);
        const reply = workerReply ? workerReply(d) : { ok: false, error: 'no reply configured' };
        worker.emit('service_media_result', { requestId: d.requestId, whatsappId: d.whatsappId, ...reply });
    });
    worker.on('service_get_inbox_chats', () => worker.emit('service_inbox_chats_result', { success: true, chats: [] }));
    worker.emit('service_status_update', { state: 'ready' });

    operator = await authedRequest(app, 'operator');
    accountant = await authedRequest(app, 'accountant');
});

afterAll((done) => {
    for (const f of createdFiles) { try { fs.unlinkSync(path.join(UPLOADS_DIR, path.basename(f))); } catch (e) { /* gone */ } }
    sockets.forEach((s) => s.close());
    io.close(() => done());
});

test('media that could not be downloaded live is stored as a retryable placeholder', async () => {
    worker.emit('service_new_message', {
        from: `${CUSTOMER}@c.us`, text: '🎤 ভয়েস মেসেজ', whatsappId: `false_${CUSTOMER}@c.us_PLACEHOLDER1`,
        notifyName: 'Test Customer', mediaTypeHint: 'audio/ogg; codecs=opus',
    });
    const row = await waitFor(async () => (await testQuery(
        'SELECT media_path, media_type FROM messages WHERE whatsapp_id = $1', [`false_${CUSTOMER}@c.us_PLACEHOLDER1`]
    )).rows[0]);
    expect(row).toEqual({ media_path: null, media_type: 'audio/ogg; codecs=opus' });
});

test('download-media fetches the file through the worker and updates the message', async () => {
    const wid = `false_${CUSTOMER}@c.us_RETRY1`;
    const id = await insertMsg({ number: CUSTOMER, whatsappId: wid, mediaType: 'audio/ogg' });
    workerReply = () => ({ ok: true, media: { mimetype: 'audio/ogg', data: Buffer.from('fake-ogg').toString('base64') } });

    const browser = await open({ token: operator.token });
    const updates = [];
    browser.on('message_media_updated', (u) => updates.push(u));

    const res = await operator.post(`/api/messages/${id}/download-media`).send({}).expect(200);
    expect(res.body).toMatchObject({ success: true, media_type: 'audio/ogg' });
    expect(res.body.media_path).toMatch(/^\/uploads\/[^/]+$/);
    createdFiles.push(res.body.media_path);
    expect(downloadRequests[downloadRequests.length - 1].whatsappId).toBe(wid);

    const file = path.join(UPLOADS_DIR, path.basename(res.body.media_path));
    expect(fs.readFileSync(file, 'utf8')).toBe('fake-ogg');
    const { rows } = await testQuery('SELECT media_path, media_type FROM messages WHERE id = $1', [id]);
    expect(rows[0]).toEqual({ media_path: res.body.media_path, media_type: 'audio/ogg' });
    expect(await waitFor(() => updates.find((u) => u.id === id))).toMatchObject({ media_path: res.body.media_path });

    // a second press does not ask WhatsApp again
    const before = downloadRequests.length;
    const again = await operator.post(`/api/messages/${id}/download-media`).send({}).expect(200);
    expect(again.body).toMatchObject({ success: true, already: true });
    expect(downloadRequests.length).toBe(before);
});

test('download-media refuses bare ids, reports worker failures and needs chat.view', async () => {
    const bare = await insertMsg({ number: CUSTOMER, whatsappId: 'BAREID123', mediaType: 'audio/ogg' });
    await operator.post(`/api/messages/${bare}/download-media`).send({}).expect(400);

    const gone = await insertMsg({ number: CUSTOMER, whatsappId: `false_${CUSTOMER}@c.us_GONE1`, mediaType: 'image/jpeg' });
    workerReply = () => ({ ok: false, error: 'Media expired on WhatsApp' });
    const res = await operator.post(`/api/messages/${gone}/download-media`).send({}).expect(422);
    expect(res.body.error).toBe('Media expired on WhatsApp');
    expect((await testQuery('SELECT media_path FROM messages WHERE id = $1', [gone])).rows[0].media_path).toBeNull();

    await operator.post('/api/messages/999999999/download-media').send({}).expect(404);
    await accountant.post(`/api/messages/${gone}/download-media`).send({}).expect(403);
});

test('message_id_cleanup migration: removes bare-id twins and refiles messages under the real chat', async () => {
    await assertOnTestDb();
    const sql = fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '1765324800000_message_id_cleanup.sql'), 'utf8');
    const up = sql.split('-- Down Migration')[0];

    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const ins = (number, wid, type, mediaPath = null, text = 'x') => client.query(
            `INSERT INTO messages (number, text, type, status, whatsapp_id, media_path, timestamp)
             VALUES ($1, $2, $3, $3, $4, $5, NOW()) RETURNING id`, [number, text, type, wid, mediaPath]
        ).then((r) => r.rows[0].id);

        // the peer's chat is known by its lid jid
        await client.query(
            `INSERT INTO conversations (chat_key, jid, kind) VALUES ($1, $2, 'direct')
             ON CONFLICT (chat_key) DO UPDATE SET jid = EXCLUDED.jid`, [PEER, '239900000001@lid']
        );
        // 1. bare-id duplicate (sent, under our own number, with the file) + its full-id twin (history, no file)
        const bareId = await ins(OWN, 'CLEANSTANZA1', 'sent', '/uploads/voice-1.ogg');
        const fullId = await ins(PEER, 'true_239900000001@lid_CLEANSTANZA1', 'sent', null);
        // 2. a sent message with a full id, filed under our own number
        const misfiled = await ins(OWN, 'true_239900000001@lid_CLEANSTANZA2', 'sent', null, 'আজ ১২০০ টাকা কেজি');
        // untouched: a message already in the right chat, and a group message
        const correct = await ins(PEER, 'false_239900000001@lid_CLEANSTANZA3', 'received');

        await client.query(up);

        const rows = (await client.query(
            'SELECT id, number, media_path FROM messages WHERE id = ANY($1) ORDER BY id', [[bareId, fullId, misfiled, correct]]
        )).rows;
        expect(rows.find((r) => r.id === bareId)).toBeUndefined();
        expect(rows.find((r) => r.id === fullId)).toMatchObject({ number: PEER, media_path: '/uploads/voice-1.ogg' });
        expect(rows.find((r) => r.id === misfiled)).toMatchObject({ number: PEER });
        expect(rows.find((r) => r.id === correct)).toMatchObject({ number: PEER });

        const conv = (await client.query('SELECT last_message_preview, last_direction FROM conversations WHERE chat_key = $1', [PEER])).rows[0];
        expect(conv.last_message_preview).toBeTruthy();
        const own = (await client.query('SELECT count(*)::int AS n FROM messages WHERE number = $1', [OWN])).rows[0].n;
        expect(own).toBe(0);
    } finally {
        await client.query('ROLLBACK');
        client.release();
    }
});
