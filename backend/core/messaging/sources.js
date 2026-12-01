/**
 * sources.js — hub side of the WhatsApp source settings (groups / status / channels / broadcast).
 * Reads and writes app_settings + wa_sources, builds the policy the worker enforces, and stores
 * messages of non-direct chats (never as customers, never answered by the AI).
 */
'use strict';

const { query } = require('../database/db-pg');
const { DEFAULT_POLICY, GROUP_MODES, isAllowed } = require('./source-policy');

const SETTING_KEYS = { groups: 'wa_source_groups', status: 'wa_source_status', channels: 'wa_source_channels', broadcast: 'wa_source_broadcast' };

const loadPolicy = async () => {
    const { rows: settings } = await query('SELECT key, value FROM app_settings WHERE key = ANY($1::text[])', [Object.values(SETTING_KEYS)]);
    const get = (k) => (settings.find((r) => r.key === SETTING_KEYS[k]) || {}).value;
    const groups = GROUP_MODES.includes(get('groups')) ? get('groups') : DEFAULT_POLICY.groups;
    const { rows: allowed } = await query("SELECT jid, download_media FROM wa_sources WHERE kind = 'group' AND enabled");
    return {
        groups,
        status: get('status') === 'true',
        channels: get('channels') === 'true',
        broadcast: get('broadcast') === 'true',
        allowedGroups: Object.fromEntries(allowed.map((r) => [r.jid, { downloadMedia: !!r.download_media }])),
    };
};

/** Policy for the worker: in 'all' mode every known group is allowed; media still follows each group's switch. */
const workerPolicy = async () => {
    const p = await loadPolicy();
    if (p.groups === 'all') {
        const { rows } = await query("SELECT jid, download_media FROM wa_sources WHERE kind = 'group'");
        p.allowedGroups = Object.fromEntries(rows.map((r) => [r.jid, { downloadMedia: !!r.download_media }]));
    }
    return p;
};

const pushPolicy = async (target) => {
    try {
        target.emit('service_source_policy', await workerPolicy());
    } catch (e) {
        console.error('[Sources] Could not push the source policy to the worker:', e.message);
    }
};

const listSources = async () => {
    const { rows } = await query(
        `SELECT s.jid, s.chat_key, s.kind, s.name, s.enabled, s.download_media, s.last_seen_at, s.updated_at,
                (SELECT count(*) FROM messages m WHERE m.number = s.chat_key AND m.chat_kind = s.kind)::int AS message_count
           FROM wa_sources s ORDER BY s.kind, s.enabled DESC, s.name NULLS LAST, s.jid`
    );
    return rows;
};

const setPolicy = async (patch) => {
    if (patch.groups !== undefined) {
        if (!GROUP_MODES.includes(patch.groups)) throw Object.assign(new Error('groups must be off, selected or all'), { status: 400 });
    }
    for (const [k, key] of Object.entries(SETTING_KEYS)) {
        if (patch[k] === undefined) continue;
        const value = k === 'groups' ? patch.groups : String(patch[k] === true || patch[k] === 'true');
        await query(
            `INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
            [key, value]
        );
    }
    return loadPolicy();
};

const setSource = async (jid, { enabled, downloadMedia }, userId = null) => {
    const { rows } = await query(
        `UPDATE wa_sources SET enabled = coalesce($2, enabled), download_media = coalesce($3, download_media),
                updated_by = $4, updated_at = NOW()
          WHERE jid = $1 RETURNING *`,
        [jid, typeof enabled === 'boolean' ? enabled : null, typeof downloadMedia === 'boolean' ? downloadMedia : null, userId]
    );
    if (!rows[0]) throw Object.assign(new Error('Unknown WhatsApp source'), { status: 404 });
    return rows[0];
};

/** Groups/channels reported by the worker: insert new ones (OFF) and refresh names. */
const upsertSeen = async (items = []) => {
    let added = 0;
    for (const it of items.slice(0, 2000)) {
        if (!it || !it.jid || !it.chatKey || !['group', 'channel', 'broadcast'].includes(it.kind)) continue;
        const { rows } = await query(
            `INSERT INTO wa_sources (jid, chat_key, kind, name, last_seen_at) VALUES ($1, $2, $3, $4, NOW())
             ON CONFLICT (jid) DO UPDATE SET name = coalesce(EXCLUDED.name, wa_sources.name), last_seen_at = NOW()
             RETURNING (xmax = 0) AS inserted`,
            [it.jid, String(it.chatKey).slice(0, 60), it.kind, it.name ? String(it.name).slice(0, 255) : null]
        );
        if (rows[0] && rows[0].inserted) added += 1;
    }
    return added;
};

/** Source row for a chat key (messages.number of a non-direct chat), or null. */
const sourceByKey = async (chatKey) => {
    const { rows } = await query('SELECT * FROM wa_sources WHERE chat_key = $1', [String(chatKey || '')]);
    return rows[0] || null;
};

/** Defense in depth: the hub re-checks the worker's decision with its own policy. */
const allowedNow = async (kind, jid) => isAllowed(await workerPolicy(), kind, jid);

/**
 * Store a message of a group/status/channel/broadcast chat. Never creates a customer.
 * @returns {Promise<object|null>} the row, or null when this WhatsApp id is already stored
 */
const storeSourceMessage = async (m) => {
    const { rows } = await query(
        `INSERT INTO messages (number, text, timestamp, status, type, whatsapp_id, media_path, media_type,
                               quoted_msg_body, metadata, chat_kind, sender_number, sender_name)
         VALUES ($1, $2, coalesce($3::timestamptz, NOW()), $4, $5, $6, $7, $8, $9, coalesce($10::jsonb, '{}'::jsonb), $11, $12, $13)
         ON CONFLICT (whatsapp_id) WHERE whatsapp_id IS NOT NULL DO NOTHING
         RETURNING *`,
        [m.chatKey, m.text || null, m.timestamp || null, m.status || 'received', m.type || 'received', m.whatsappId || null,
            m.mediaPath || null, m.mediaType || null, m.quotedMsg || null, m.metadata ? JSON.stringify(m.metadata) : null,
            m.chatKind, m.senderNumber || null, m.senderName ? String(m.senderName).slice(0, 150) : null]
    );
    return rows[0] || null;
};

/** Customer name for a group member's number (the "marked as customer" link), or null. */
const customerNameFor = async (number) => {
    if (!number) return null;
    const { rows } = await query('SELECT name FROM customers WHERE number = $1', [String(number)]);
    return rows[0] ? rows[0].name : null;
};

module.exports = {
    SETTING_KEYS, loadPolicy, workerPolicy, pushPolicy, listSources, setPolicy, setSource, upsertSeen,
    sourceByKey, allowedNow, storeSourceMessage, customerNameFor,
};
