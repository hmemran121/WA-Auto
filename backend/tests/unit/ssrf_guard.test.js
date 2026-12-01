/**
 * Phase A-9 (I-9): SSRF guard for user-supplied scrape URLs.
 */
'use strict';

const http = require('http');
const {
    isBlockedAddress, assertSafeUrl, assertSafeUrlShape, createSafeLookup, safeAxios, SsrfError,
} = require('../../core/net/ssrf-guard');

/** dns.lookup stub returning fixed addresses */
const fakeLookup = (addresses) => (host, opts, cb) => cb(null, addresses.map((address) => ({ address, family: address.includes(':') ? 6 : 4 })));

describe('isBlockedAddress', () => {
    test.each([
        '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254',
        '100.64.0.1', '0.0.0.0', '224.0.0.1', '255.255.255.255',
        '::1', '::', 'fd00::1', 'fe80::1', 'ff02::1',
        '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:169.254.169.254', '64:ff9b::a9fe:a9fe',
        'not-an-ip', '',
    ])('blocks %s', (ip) => expect(isBlockedAddress(ip)).toBe(true));

    test.each(['8.8.8.8', '1.1.1.1', '172.32.0.1', '104.16.0.1', '2606:4700::1111', '::ffff:8.8.8.8'])(
        'allows public %s', (ip) => expect(isBlockedAddress(ip)).toBe(false)
    );
});

describe('assertSafeUrl', () => {
    test.each([
        ['file:///etc/passwd', /http and https/],
        ['gopher://example.com/', /http and https/],
        ['javascript:alert(1)', /http and https/],
        ['http://user:pass@example.com/', /credentials/],
        ['http://127.0.0.1:3001/api/v1/auth/me', /not allowed/],
        ['http://[::1]/', /not allowed/],
        ['http://169.254.169.254/latest/meta-data/', /not allowed/],
        ['http://localhost:5432/', /not allowed/],
        ['http://printer.local/', /not allowed/],
        ['not a url', /valid http/],
        [undefined, /valid http/],
    ])('rejects %s', async (url, msg) => {
        await expect(assertSafeUrl(url, { lookup: fakeLookup(['93.184.216.34']) })).rejects.toThrow(msg);
    });

    test('rejects a public-looking name that resolves to a private address', async () => {
        await expect(assertSafeUrl('https://evil.example/', { lookup: fakeLookup(['10.0.0.5']) })).rejects.toBeInstanceOf(SsrfError);
    });

    test('rejects when ANY resolved address is private (round-robin rebinding)', async () => {
        await expect(assertSafeUrl('https://mixed.example/', { lookup: fakeLookup(['93.184.216.34', '127.0.0.1']) })).rejects.toThrow(/127\.0\.0\.1/);
    });

    test('accepts a public https URL', async () => {
        await expect(assertSafeUrl('https://shop.example/products', { lookup: fakeLookup(['93.184.216.34']) }))
            .resolves.toBe('https://shop.example/products');
    });

    test('shape check (no DNS) for saved settings', () => {
        expect(assertSafeUrlShape('https://freshflowbd.example')).toBe('https://freshflowbd.example/');
        expect(() => assertSafeUrlShape('http://192.168.0.1/')).toThrow(SsrfError);
        expect(() => assertSafeUrlShape('ftp://x.example/')).toThrow(SsrfError);
    });
});

describe('connect-time enforcement', () => {
    let server;
    let port;
    beforeAll((done) => {
        server = http.createServer((req, res) => {
            if (req.url === '/redirect') {
                res.writeHead(302, { Location: `http://127.0.0.1:${port}/secret` });
                return res.end();
            }
            res.end('internal secret');
        }).listen(0, '127.0.0.1', () => { port = server.address().port; done(); });
    });
    afterAll((done) => { server.close(() => done()); });

    test('safe lookup refuses names resolving to private addresses', (done) => {
        createSafeLookup(fakeLookup(['192.168.1.10']))('router.example', {}, (err) => {
            expect(err).toBeInstanceOf(SsrfError);
            done();
        });
    });

    test('safeAxios cannot reach a loopback service (IP literal or localhost)', async () => {
        await expect(safeAxios.get(`http://127.0.0.1:${port}/secret`)).rejects.toThrow(/non-public/);
        await expect(safeAxios.get(`http://localhost:${port}/secret`)).rejects.toThrow(/non-public/);
    });

    test('safeAxios refuses non-http schemes', async () => {
        await expect(safeAxios.get('file:///etc/passwd')).rejects.toThrow(/http and https/);
    });
});
