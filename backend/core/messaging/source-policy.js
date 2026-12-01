/**
 * source-policy.js — which WhatsApp sources the app accepts (pure; used by the worker AND the hub).
 *
 * Kinds: direct (1:1 chat), group (@g.us), status (status@broadcast), channel (@newsletter),
 * broadcast (other @broadcast lists). Direct chats are always accepted. The rest follow the policy
 * the hub builds from app_settings + wa_sources and pushes to the worker:
 *   { groups: 'off'|'selected'|'all', status: bool, channels: bool, broadcast: bool,
 *     allowedGroups: { [jid]: { downloadMedia: bool } } }
 * Until the worker has received a policy, everything except direct chats is blocked.
 */
'use strict';

const DEFAULT_POLICY = Object.freeze({ groups: 'selected', status: false, channels: false, broadcast: false, allowedGroups: {} });
const GROUP_MODES = ['off', 'selected', 'all'];
const STATUS_CHAT_KEY = 'status-updates';

/** @returns {{kind: 'direct'|'group'|'status'|'channel'|'broadcast', chatKey: string, jid: string}} */
const classifyJid = (rawJid) => {
    const jid = String(rawJid || '').trim();
    const local = jid.split('@')[0];
    if (jid === 'status@broadcast') return { kind: 'status', chatKey: STATUS_CHAT_KEY, jid };
    if (jid.endsWith('@newsletter')) return { kind: 'channel', chatKey: local.replace(/[^\d]/g, ''), jid };
    if (jid.endsWith('@broadcast')) return { kind: 'broadcast', chatKey: local.replace(/[^\d]/g, ''), jid };
    // Legacy group ids look like "8801xxxxxxxxx-1600000000"
    if (jid.endsWith('@g.us')) return { kind: 'group', chatKey: local.replace(/[^\d-]/g, ''), jid };
    return { kind: 'direct', chatKey: local, jid };
};

/** Group id digits (as stored in messages.number) -> WhatsApp jid */
const groupJidFromKey = (chatKey) => `${chatKey}@g.us`;
const looksLikeGroupKey = (key) => /^120363\d{12,}$/.test(String(key || '')) || /^\d{10,15}-\d{9,11}$/.test(String(key || ''));

const isAllowed = (policy, kind, jid) => {
    const p = policy || DEFAULT_POLICY;
    switch (kind) {
        case 'direct': return true;
        case 'group':
            if (p.groups === 'all') return true;
            if (p.groups === 'selected') return !!(p.allowedGroups && p.allowedGroups[jid]);
            return false;
        case 'status': return p.status === true;
        case 'channel': return p.channels === true;
        case 'broadcast': return p.broadcast === true;
        default: return false;
    }
};

/** Media is downloaded for direct chats, and for groups only where the group's switch is on. */
const shouldDownloadMedia = (policy, kind, jid) => {
    if (kind === 'direct') return true;
    if (kind !== 'group') return false;
    const g = policy && policy.allowedGroups && policy.allowedGroups[jid];
    return !!(g && g.downloadMedia);
};

module.exports = { DEFAULT_POLICY, GROUP_MODES, STATUS_CHAT_KEY, classifyJid, groupJidFromKey, looksLikeGroupKey, isAllowed, shouldDownloadMedia };
