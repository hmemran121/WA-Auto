/**
 * Phase A-5: file safety.
 *  C-3  attachment paths can only resolve inside backend/uploads (worker read path)
 *  C-4  incoming media is stored under a server-generated name (never the payload's filename)
 *  C-8  uploads: MIME allowlist, size limit, generated names
 *       /uploads requires a session and sends nosniff / CSP sandbox / Content-Disposition
 *
 * Files this suite writes into backend/uploads are tracked and deleted in afterAll.
 */
'use strict';

process.env.UPLOAD_MAX_MB = '1'; // read when server.js loads

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { io: connect } = require('socket.io-client');
const app = require('../../server');
const { authedRequest } = require('../helpers/auth');
const { getServiceToken } = require('../../core/auth/service-token');
const { UPLOADS_DIR, resolveUploadPath, storedFilename } = require('../../utils/uploads');

const created = new Set();
const track = (urlOrName) => {
    const p = resolveUploadPath(urlOrName);
    if (p) created.add(p);
    return p;
};

afterAll(() => {
    for (const p of created) { try { fs.unlinkSync(p); } catch (e) { /* already gone */ } }
});

describe('resolveUploadPath (C-3)', () => {
    test.each([
        ['/uploads/a.jpg'],
        ['uploads/a.jpg'],
        ['a.jpg'],
        ['http://localhost:3001/uploads/a.jpg'],
        ['http://localhost:3000/uploads/sub/a.jpg'],
    ])('allows %s', (ref) => {
        const p = resolveUploadPath(ref);
        expect(p).toBeTruthy();
        expect(p.startsWith(UPLOADS_DIR + path.sep)).toBe(true);
    });

    test.each([
        ['../.env'],
        ['/uploads/../.env'],
        ['uploads/../../server.js'],
        ['..\\..\\.env'],
        ['C:\\Windows\\win.ini'],
        ['/etc/passwd'],
        ['http://localhost:3001/uploads/../../.env'],
        ['http://localhost:3001/uploads/%2e%2e/%2e%2e/.env'],
        ['http://evil.example/.env'],
        ['/uploads/'],
        ['uploads/x\0.jpg'],
        [''],
        [null],
        [{ url: 'a.jpg' }],
    ])('refuses %p', (ref) => {
        expect(resolveUploadPath(ref)).toBeNull();
    });

    test('refuses a symlink inside uploads/ that points outside it', () => {
        const outside = path.join(os.tmpdir(), `outside-${Date.now()}.txt`);
        fs.writeFileSync(outside, 'secret');
        const link = path.join(UPLOADS_DIR, `link-${Date.now()}.txt`);
        try {
            fs.symlinkSync(outside, link);
        } catch (e) {
            fs.unlinkSync(outside);
            return; // symlinks need extra privileges on Windows; covered on Linux CI
        }
        created.add(link);
        try {
            expect(resolveUploadPath(path.basename(link))).toBeNull();
        } finally {
            fs.unlinkSync(outside);
        }
    });

    test('the WhatsApp worker resolves attachments only through resolveUploadPath', () => {
        const src = fs.readFileSync(path.join(__dirname, '../../whatsapp-service.js'), 'utf8');
        expect(src).toContain('resolveUploadPath(attach.url)');
        expect(src).not.toMatch(/path\.isAbsolute\(effectiveUrl\)/);
        expect(src).not.toMatch(/path\.resolve\(__dirname, sanitizedUrl\)/);
    });

    test('storedFilename never contains a client name and maps unknown types to .bin', () => {
        expect(storedFilename('image/png')).toMatch(/^\d+-[0-9a-f]{16}\.png$/);
        expect(storedFilename('text/html')).toMatch(/\.bin$/);
        expect(storedFilename(undefined)).toMatch(/\.bin$/);
    });
});

describe('upload endpoint (C-8)', () => {
    let api;
    beforeAll(async () => { api = await authedRequest(app, 'operator'); });

    const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');

    test('an allowed image is stored under a generated name (client name ignored)', async () => {
        const res = await api.post('/api/upload').attach('file', PNG, { filename: '../../evil name.png', contentType: 'image/png' });
        expect(res.status).toBe(200);
        expect(res.body.url).toMatch(/^\/uploads\/\d+-[0-9a-f]{16}\.png$/);
        expect(res.body.originalName).toBe('evil name.png'); // display only (multer strips the path)
        expect(fs.existsSync(track(res.body.url))).toBe(true);
        expect(fs.existsSync(path.resolve(UPLOADS_DIR, '../../evil name.png'))).toBe(false);
    });

    test.each([
        ['text/html', 'page.html', '<script>alert(1)</script>'],
        ['image/svg+xml', 'x.svg', '<svg onload="alert(1)"/>'],
        ['application/javascript', 'x.js', 'alert(1)'],
        ['application/x-msdownload', 'x.exe', 'MZ'],
    ])('%s is refused with 415', async (type, name, body) => {
        const res = await api.post('/api/upload').attach('file', Buffer.from(body), { filename: name, contentType: type });
        expect(res.status).toBe(415);
        expect(res.body.code).toBe('UNSUPPORTED_TYPE');
    });

    test('a file over the size limit is refused with 413 and not kept', async () => {
        const before = new Set(fs.readdirSync(UPLOADS_DIR));
        const big = Buffer.alloc(1.5 * 1024 * 1024, 1);
        const res = await api.post('/api/upload').attach('file', big, { filename: 'big.png', contentType: 'image/png' });
        expect(res.status).toBe(413);
        const leftovers = fs.readdirSync(UPLOADS_DIR).filter((f) => !before.has(f));
        leftovers.forEach((f) => created.add(path.join(UPLOADS_DIR, f)));
        expect(leftovers).toEqual([]);
    });

    test('accountants may upload (receipts/invoices via purchases.manage)', async () => {
        const accountantApi = await authedRequest(app, 'accountant');
        const res = await accountantApi.post('/api/upload').attach('file', PNG, { filename: 'a.png', contentType: 'image/png' });
        expect(res.status).not.toBe(403); // purchases.manage allows receipts/invoices
    });
});

describe('serving /uploads', () => {
    let api;
    let imageName;
    let textName;
    beforeAll(async () => {
        api = await authedRequest(app, 'operator');
        imageName = storedFilename('image/png');
        textName = storedFilename('text/plain');
        fs.writeFileSync(track(imageName), Buffer.from('89504e470d0a1a0a', 'hex'));
        fs.writeFileSync(track(textName), 'hello');
    });

    test('anonymous requests are refused', async () => {
        const res = await request(app).get(`/uploads/${imageName}`);
        expect(res.status).toBe(401);
    });

    test('images render inline with nosniff and a sandboxing CSP', async () => {
        const res = await api.get(`/uploads/${imageName}`);
        expect(res.status).toBe(200);
        expect(res.headers['x-content-type-options']).toBe('nosniff');
        expect(res.headers['content-security-policy']).toMatch(/sandbox/);
        expect(res.headers['content-disposition']).toBeUndefined();
        expect(res.headers['cache-control']).toMatch(/private/);
    });

    test('non-media files are forced to download', async () => {
        const res = await api.get(`/uploads/${textName}`);
        expect(res.status).toBe(200);
        expect(res.headers['content-disposition']).toMatch(/^attachment/);
    });

    test('no directory listing, no traversal, no writes', async () => {
        expect((await api.get('/uploads/')).status).toBe(404);
        expect([400, 403, 404]).toContain((await api.get('/uploads/..%2f..%2f.env')).status);
        expect((await api.post('/uploads/x.png')).status).toBe(405);
    });
});

describe('incoming media from the worker (C-4)', () => {
    const { httpServer, io } = app;
    let worker;

    beforeAll((done) => {
        httpServer.listen(0, '127.0.0.1', () => {
            worker = connect(`http://127.0.0.1:${httpServer.address().port}`, {
                reconnection: false, forceNew: true, auth: { serviceToken: getServiceToken() },
            });
            worker.once('connect', () => done());
            worker.once('connect_error', done);
        });
    });

    afterAll((done) => {
        if (worker) worker.close();
        io.close(() => done());
    });

    test('a payload filename with ../ is ignored: the file lands in uploads/ under a generated name', async () => {
        const marker = `a5-evil-${Date.now()}.txt`;
        const escapeTarget = path.resolve(UPLOADS_DIR, '..', '..', marker);
        const before = new Set(fs.readdirSync(UPLOADS_DIR));

        worker.emit('service_history_result', {
            success: true,
            chatId: '8801700000099@c.us',
            messages: [{
                id: `hist-${Date.now()}`,
                body: 'history media',
                fromMe: false,
                timestamp: Math.floor(Date.now() / 1000),
                media: { filename: `../../${marker}`, mimetype: 'text/plain', data: Buffer.from('payload').toString('base64') },
            }],
        });

        let added = [];
        for (let i = 0; i < 40; i++) {
            await new Promise((r) => setTimeout(r, 100));
            added = fs.readdirSync(UPLOADS_DIR).filter((f) => !before.has(f));
            // the hub creates the file, then writes it: wait for its content, not only its name
            // (under load the read once came too early and found it empty, 2026-12-10)
            if (added.length && fs.statSync(path.join(UPLOADS_DIR, added[0])).size > 0) break;
        }
        added.forEach((f) => created.add(path.join(UPLOADS_DIR, f)));

        expect(fs.existsSync(escapeTarget)).toBe(false);
        expect(added.length).toBe(1);
        expect(added[0]).toMatch(/^\d+-[0-9a-f]{16}\.txt$/);
        expect(fs.readFileSync(path.join(UPLOADS_DIR, added[0]), 'utf8')).toBe('payload');
    });
});
