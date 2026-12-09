/**
 * F9 (docs/plan/SCHEDULE_TEST.md, 2026-12-09), through the real hub with a fake worker. The worker sends media to
 * the hub as base64 inside socket messages (an incoming photo / video, a re-downloaded file) and allows files up to
 * 25 MB, but the hub's socket.io server kept the 1 MB default (maxHttpBufferSize). Anything bigger closed the
 * worker's connection: the message was lost, a re-download timed out, and every reconnect ran a full inbox sync
 * (seen on the live app after each "Media re-downloaded … (video/mp4)").
 */
'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');
const { getServiceToken } = require('../../core/auth/service-token');
const { UPLOADS_DIR } = require('../../utils/uploads');

const { httpServer, io } = app;
const NUMBER = '8801788000963';
const MB = 1024 * 1024;

let url;
let worker;
let workerDrops = 0;
const sockets = [];

const open = (auth) => new Promise((resolve, reject) => {
    const s = connect(url, { reconnection: false, forceNew: true, auth });
    sockets.push(s);
    s.once('connect', () => resolve(s));
    s.once('connect_error', reject);
});
const waitFor = async (fn, ms = 8000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
        const v = await fn();
        if (v) return v;
        await new Promise((r) => setTimeout(r, 50));
    }
    return fn();
};
const bigBase64 = (bytes) => crypto.randomBytes(bytes).toString('base64');
const rowOf = async (whatsappId) => (await testQuery('SELECT id, media_path, media_type FROM messages WHERE whatsapp_id = $1', [whatsappId])).rows[0];

beforeAll(async () => {
    await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    url = `http://127.0.0.1:${httpServer.address().port}`;
    await testQuery('DELETE FROM messages WHERE number = $1', [NUMBER]);
    worker = await open({ serviceToken: getServiceToken() });
    worker.on('disconnect', () => { workerDrops += 1; });
    worker.on('service_get_inbox_chats', () => worker.emit('service_inbox_chats_result', { success: true, chats: [] }));
    worker.emit('service_status_update', { state: 'ready' });
    await new Promise((r) => setTimeout(r, 100));
});

afterAll(async () => {
    const files = (await testQuery('SELECT media_path FROM messages WHERE number = $1 AND media_path IS NOT NULL', [NUMBER])).rows;
    for (const f of files) { try { fs.unlinkSync(path.join(UPLOADS_DIR, path.basename(f.media_path))); } catch (e) { /* gone */ } }
    await testQuery('DELETE FROM messages WHERE number = $1', [NUMBER]);
    sockets.forEach((s) => s.close());
    await new Promise((done) => io.close(() => done()));
});

test('an incoming 2 MB photo is stored and the worker stays connected', async () => {
    const whatsappId = `false_${NUMBER}@c.us_BIGPHOTO`;
    worker.emit('service_new_message', {
        from: `${NUMBER}@c.us`, text: '', whatsappId, notifyName: 'Big Photo',
        media: { mimetype: 'image/jpeg', data: bigBase64(2 * MB), filename: 'big.jpg' },
    });
    const row = await waitFor(async () => { const r = await rowOf(whatsappId); return r && r.media_path ? r : null; });
    expect(row).toMatchObject({ media_type: 'image/jpeg' });
    expect(fs.statSync(path.join(UPLOADS_DIR, path.basename(row.media_path))).size).toBe(2 * MB);
    expect(workerDrops).toBe(0);
    expect(worker.connected).toBe(true);
});

test('re-downloading a 3 MB video works and the worker stays connected', async () => {
    const whatsappId = `false_${NUMBER}@c.us_BIGVIDEO`;
    const id = (await testQuery(
        `INSERT INTO messages (number, text, type, status, whatsapp_id, media_type) VALUES ($1, '🎥 Video', 'received', 'received', $2, 'video/mp4') RETURNING id`,
        [NUMBER, whatsappId],
    )).rows[0].id;
    worker.once('service_download_media', (d) => worker.emit('service_media_result', {
        requestId: d.requestId, whatsappId: d.whatsappId, ok: true, media: { mimetype: 'video/mp4', data: bigBase64(3 * MB) },
    }));
    const api = await authedRequest(app, 'operator');
    const res = await api.post(`/api/messages/${id}/download-media`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ success: true, media_type: 'video/mp4' });
    expect(fs.statSync(path.join(UPLOADS_DIR, path.basename(res.body.media_path))).size).toBe(3 * MB);
    expect(workerDrops).toBe(0);
});
