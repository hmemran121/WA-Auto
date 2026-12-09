// F9: the hub's socket limit must fit the largest media file the worker sends (as base64). The worker
// (whatsapp-service.js) cannot be required in a test (it starts WhatsApp), so its constant is read from the source.
const fs = require('fs');
const path = require('path');
const { MAX_MEDIA_BYTES, SOCKET_MAX_BUFFER_BYTES, base64Length } = require('../../core/messaging/media-limits');

test('base64 grows a file by 4/3 (rounded up to whole groups of 4)', () => {
    expect(base64Length(0)).toBe(0);
    expect(base64Length(1)).toBe(4);
    expect(base64Length(3)).toBe(4);
    expect(base64Length(4)).toBe(8);
    expect(base64Length(3 * 1024 * 1024)).toBe(Buffer.alloc(3 * 1024 * 1024).toString('base64').length);
});

test('the socket limit holds the largest media file as base64, well above the 1 MB default', () => {
    expect(SOCKET_MAX_BUFFER_BYTES).toBeGreaterThan(base64Length(MAX_MEDIA_BYTES));
    expect(SOCKET_MAX_BUFFER_BYTES).toBeGreaterThan(1e6);
});

test('the worker downloads no bigger files than the hub accepts (same MAX_MEDIA_BYTES)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', '..', 'whatsapp-service.js'), 'utf8');
    const m = src.match(/const MAX_MEDIA_BYTES = ([\d\s*]+);/);
    expect(m).not.toBeNull();
    const workerMax = m[1].split('*').map((n) => parseInt(n.trim(), 10)).reduce((a, b) => a * b, 1);
    expect(workerMax).toBe(MAX_MEDIA_BYTES);
});
