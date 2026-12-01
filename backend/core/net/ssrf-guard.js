/**
 * ssrf-guard.js — outbound fetches of user-supplied URLs (Phase A-9, I-9).
 *
 * The scraper / "scrape to knowledge" features fetch URLs that a user typed. Without a guard they
 * can be pointed at the server itself (http://127.0.0.1:3001, the PG port), the LAN router or a
 * cloud metadata endpoint (169.254.169.254).
 *
 *  - assertSafeUrl(url): http/https only, no embedded credentials, and EVERY address the hostname
 *    resolves to must be public. Throws SsrfError otherwise.
 *  - safeAxios: an axios instance whose HTTP(S) agents validate the address at connect time
 *    (covers redirects and DNS rebinding between check and connect), with no env proxy and size caps.
 *  - isBlockedAddress(ip): the address policy itself.
 *
 * The browser-based driver (Playwright) checks the start URL and every request it makes with
 * assertSafeUrl via page.route (see scraper-driver.js).
 */
'use strict';

const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const axios = require('axios');

class SsrfError extends Error {
    constructor(message) {
        super(message);
        this.name = 'SsrfError';
        this.code = 'SSRF_BLOCKED';
        this.status = 400;
    }
}

const blocked = new net.BlockList();
// IPv4
[
    ['0.0.0.0', 8],        // "this" network
    ['10.0.0.0', 8],       // private
    ['100.64.0.0', 10],    // carrier-grade NAT
    ['127.0.0.0', 8],      // loopback
    ['169.254.0.0', 16],   // link-local (cloud metadata)
    ['172.16.0.0', 12],    // private
    ['192.0.0.0', 24],     // IETF protocol assignments
    ['192.0.2.0', 24],     // TEST-NET-1
    ['192.88.99.0', 24],   // 6to4 relay
    ['192.168.0.0', 16],   // private
    ['198.18.0.0', 15],    // benchmarking
    ['198.51.100.0', 24],  // TEST-NET-2
    ['203.0.113.0', 24],   // TEST-NET-3
    ['224.0.0.0', 4],      // multicast
    ['240.0.0.0', 4],      // reserved + broadcast
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv4'));
// IPv6
[
    ['::', 128],           // unspecified
    ['::1', 128],          // loopback
    ['100::', 64],         // discard
    ['2001:db8::', 32],    // documentation
    ['fc00::', 7],         // unique local
    ['fe80::', 10],        // link-local
    ['fec0::', 10],        // site-local (deprecated)
    ['ff00::', 8],         // multicast
].forEach(([a, p]) => blocked.addSubnet(a, p, 'ipv6'));

/** IPv4 embedded in IPv4-mapped (::ffff:a.b.c.d), IPv4-compatible or NAT64 (64:ff9b::/96) addresses. */
const embeddedIPv4 = (ip) => {
    const lower = ip.toLowerCase();
    const dotted = lower.match(/^(?:::ffff:|::|64:ff9b::)(\d{1,3}(?:\.\d{1,3}){3})$/);
    if (dotted) return dotted[1];
    const hex = lower.match(/^(?:::ffff:|64:ff9b::)([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (hex) {
        const hi = parseInt(hex[1], 16);
        const lo = parseInt(hex[2], 16);
        return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    }
    return null;
};

/** True when `ip` is not a public unicast address (fails closed for anything unparsable). */
const isBlockedAddress = (ip) => {
    const raw = String(ip || '').replace(/^\[|\]$/g, '').split('%')[0];
    const family = net.isIP(raw);
    if (family === 4) return blocked.check(raw, 'ipv4');
    if (family === 6) {
        const v4 = embeddedIPv4(raw);
        if (v4) return blocked.check(v4, 'ipv4');
        return blocked.check(raw, 'ipv6');
    }
    return true;
};

const MAX_URL_LENGTH = 2048;

/** Parses and checks scheme / credentials (no DNS). Returns a URL object. */
const parseSafeUrl = (input) => {
    if (typeof input !== 'string' || !input.trim() || input.length > MAX_URL_LENGTH) throw new SsrfError('A valid http(s) URL is required.');
    let url;
    try { url = new URL(input.trim()); } catch { throw new SsrfError('A valid http(s) URL is required.'); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new SsrfError('Only http and https URLs are allowed.');
    if (url.username || url.password) throw new SsrfError('URLs with credentials are not allowed.');
    if (!url.hostname) throw new SsrfError('A valid http(s) URL is required.');
    return url;
};

/**
 * Resolves a hostname and rejects it if ANY of its addresses is non-public.
 * @param {string} hostname
 * @param {Function} [lookup] dns.lookup-compatible (injectable for tests)
 */
const assertPublicHost = async (hostname, lookup = dns.lookup) => {
    const host = hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host)) {
        if (isBlockedAddress(host)) throw new SsrfError(`Address ${host} is not allowed (private, loopback or link-local).`);
        return [host];
    }
    if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw new SsrfError(`Host ${host} is not allowed.`);
    const addresses = await new Promise((resolve, reject) => {
        lookup(host, { all: true, verbatim: true }, (err, res) => (err ? reject(new SsrfError(`Could not resolve ${host}.`)) : resolve(res)));
    });
    if (!addresses.length) throw new SsrfError(`Could not resolve ${host}.`);
    const bad = addresses.find((a) => isBlockedAddress(a.address));
    if (bad) throw new SsrfError(`Host ${host} resolves to a non-public address (${bad.address}).`);
    return addresses.map((a) => a.address);
};

/**
 * Check without DNS (for saving settings): scheme, credentials, IP literals and local names.
 * The full check (assertSafeUrl) still runs before anything is fetched.
 */
const assertSafeUrlShape = (input) => {
    const url = parseSafeUrl(input);
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isBlockedAddress(host)) throw new SsrfError(`Address ${host} is not allowed (private, loopback or link-local).`);
    if (/^localhost$|\.localhost$|\.local$|\.internal$/i.test(host)) throw new SsrfError(`Host ${host} is not allowed.`);
    return url.href;
};

/** Full check: scheme, credentials, and every resolved address. Returns the normalised href. */
const assertSafeUrl = async (input, { lookup } = {}) => {
    const url = parseSafeUrl(input);
    await assertPublicHost(url.hostname, lookup);
    return url.href;
};

/** dns.lookup replacement for http(s).Agent: refuses to connect to non-public addresses. */
const createSafeLookup = (lookup = dns.lookup) => (hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    const opts = typeof options === 'function' ? {} : (typeof options === 'number' ? { family: options } : (options || {}));
    lookup(hostname, { ...opts, all: true, verbatim: true }, (err, addresses) => {
        if (err) return cb(err);
        const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: net.isIP(addresses) }];
        const bad = list.find((a) => isBlockedAddress(a.address));
        if (!list.length || bad) {
            return cb(new SsrfError(`Blocked connection to ${hostname}${bad ? ` (${bad.address})` : ''}: non-public address.`));
        }
        if (opts.all) return cb(null, list);
        return cb(null, list[0].address, list[0].family);
    });
};

const safeLookup = createSafeLookup();

/**
 * Node does not call `lookup` when the host is an IP literal (e.g. a redirect to http://127.0.0.1/),
 * so the agents also check the literal before opening the socket.
 */
const guardConnection = (AgentClass) => class extends AgentClass {
    createConnection(options, oncreate) {
        const host = String((options && (options.host || options.hostname)) || '').replace(/^\[|\]$/g, '');
        if (net.isIP(host) && isBlockedAddress(host)) {
            const err = new SsrfError(`Blocked connection to ${host}: non-public address.`);
            if (typeof oncreate === 'function') {
                process.nextTick(() => oncreate(err));
                return undefined;
            }
            throw err;
        }
        return super.createConnection(options, oncreate);
    }
};
const SafeHttpAgent = guardConnection(http.Agent);
const SafeHttpsAgent = guardConnection(https.Agent);
const safeHttpAgent = new SafeHttpAgent({ lookup: safeLookup, keepAlive: false });
const safeHttpsAgent = new SafeHttpsAgent({ lookup: safeLookup, keepAlive: false });

const MAX_RESPONSE_BYTES = 10 * 1024 * 1024;

/** axios with address checks at connect time (incl. every redirect hop), no env proxy, size caps. */
const safeAxios = axios.create({
    httpAgent: safeHttpAgent,
    httpsAgent: safeHttpsAgent,
    proxy: false,
    maxRedirects: 5,
    maxContentLength: MAX_RESPONSE_BYTES,
    maxBodyLength: MAX_RESPONSE_BYTES,
    timeout: 20000,
});
safeAxios.interceptors.request.use((config) => {
    // Scheme/credential check up front (addresses are checked by the agents' lookup)
    const full = config.baseURL && !/^https?:\/\//i.test(config.url || '') ? new URL(config.url, config.baseURL).href : config.url;
    parseSafeUrl(full);
    return config;
});

module.exports = {
    SsrfError,
    isBlockedAddress,
    parseSafeUrl,
    assertPublicHost,
    assertSafeUrl,
    assertSafeUrlShape,
    createSafeLookup,
    safeAxios,
    safeHttpAgent,
    safeHttpsAgent,
};
