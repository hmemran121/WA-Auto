/**
 * uploads.js — the only way code should turn a media reference into a file path (Phase A-5).
 *
 *   resolveUploadPath(ref)   '/uploads/x.jpg' | 'uploads/x.jpg' | 'x.jpg' | 'http://host/uploads/x.jpg'
 *                            -> absolute path INSIDE backend/uploads, or null. Rejects '../', absolute
 *                               paths elsewhere, NUL bytes, and symlinks that point outside uploads/.
 *   storedFilename(mime)     server-generated name; never derived from a client/WhatsApp filename
 *   UPLOAD_MIME_TYPES        what staff may upload (allowlist) and the extension each is stored as
 *   isInlineSafe(file)       images/audio/video are shown inline; everything else downloads
 *
 * Before A-5 the worker resolved attachment URLs with path.resolve(__dirname, url), so a URL like
 * "../.env" or "C:\\..." made it read and SEND arbitrary files over WhatsApp (audit C-3), and the hub
 * wrote incoming media under a filename taken from the socket payload (C-4).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const UPLOADS_DIR = path.resolve(__dirname, '..', 'uploads');

const ensureUploadsDir = () => {
    if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    return UPLOADS_DIR;
};

const isInside = (root, candidate) => candidate === root ? false : candidate.startsWith(root + path.sep);

/**
 * @param {string} ref media reference as stored in the DB or sent by the UI
 * @returns {string|null} absolute path inside UPLOADS_DIR, or null if the reference is not allowed
 */
const resolveUploadPath = (ref) => {
    if (typeof ref !== 'string' || ref.trim() === '' || ref.includes('\0')) return null;
    let rel = ref.trim();

    if (/^https?:\/\//i.test(rel)) {
        let pathname;
        try { pathname = decodeURIComponent(new URL(rel).pathname); } catch (e) { return null; }
        const idx = pathname.indexOf('/uploads/');
        if (idx < 0) return null;
        rel = pathname.slice(idx + '/uploads/'.length);
    } else {
        rel = rel.replace(/\\/g, '/');
        if (rel.startsWith('/') && !rel.startsWith('/uploads/')) return null; // absolute path elsewhere
        rel = rel.replace(/^\/+/, '');
        if (rel.startsWith('uploads/')) rel = rel.slice('uploads/'.length);
    }
    if (!rel || rel.includes('\0')) return null;

    const full = path.resolve(UPLOADS_DIR, rel);
    if (!isInside(UPLOADS_DIR, full)) return null;

    // A symlink inside uploads/ must not lead outside it
    try {
        if (fs.existsSync(full)) {
            const realRoot = fs.realpathSync(UPLOADS_DIR);
            if (!isInside(realRoot, fs.realpathSync(full))) return null;
        }
    } catch (e) {
        return null;
    }
    return full;
};

/** Staff upload allowlist: MIME type -> stored extension. (No HTML, SVG, XML, JS or executables.) */
const UPLOAD_MIME_TYPES = Object.freeze({
    'image/jpeg': 'jpg',
    'image/png': 'png',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'audio/ogg': 'ogg',
    'audio/opus': 'opus',
    'audio/mpeg': 'mp3',
    'audio/mp4': 'm4a',
    'audio/x-m4a': 'm4a',
    'audio/aac': 'aac',
    'audio/wav': 'wav',
    'audio/x-wav': 'wav',
    'audio/webm': 'webm',
    'audio/amr': 'amr',
    'video/mp4': 'mp4',
    'video/3gpp': '3gp',
    'video/webm': 'webm',
    'video/quicktime': 'mov',
    'application/pdf': 'pdf',
    'application/msword': 'doc',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
    'application/vnd.ms-excel': 'xls',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx',
    'text/plain': 'txt',
    'text/csv': 'csv',
});

/** Extensions for media received from WhatsApp (any type may arrive; unknown -> .bin, never inline). */
const RECEIVED_MIME_EXTENSIONS = Object.freeze({
    ...UPLOAD_MIME_TYPES,
    'video/x-matroska': 'mkv',
    'image/heic': 'heic',
    'application/zip': 'zip',
});

const baseMime = (mime) => String(mime || '').split(';')[0].trim().toLowerCase();

const isAllowedUploadMime = (mime) => Object.prototype.hasOwnProperty.call(UPLOAD_MIME_TYPES, baseMime(mime));

const extensionForMime = (mime) => RECEIVED_MIME_EXTENSIONS[baseMime(mime)] || 'bin';

/** Server-generated, unguessable filename. The client/WhatsApp filename is never used. */
const storedFilename = (mime, prefix = '') =>
    `${prefix}${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${extensionForMime(mime)}`;

const INLINE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'ogg', 'opus', 'mp3', 'm4a', 'aac', 'wav', 'webm', 'amr', 'mp4', '3gp', 'mov', 'oga']);

/** Images/audio/video render inline (<img>, <audio>, <video>); anything else is a download. */
const isInlineSafe = (filePath) => INLINE_EXTENSIONS.has(path.extname(filePath).slice(1).toLowerCase());

module.exports = {
    UPLOADS_DIR,
    ensureUploadsDir,
    resolveUploadPath,
    UPLOAD_MIME_TYPES,
    isAllowedUploadMime,
    extensionForMime,
    storedFilename,
    isInlineSafe,
    baseMime,
};
