/**
 * web-push.js — browser notifications for staff (PWA, message-section Phase 4).
 *
 * VAPID keys: WEB_PUSH_PUBLIC_KEY / WEB_PUSH_PRIVATE_KEY / WEB_PUSH_SUBJECT from the environment
 * (recommended on the VPS), otherwise generated once and kept in app_settings ('web_push_vapid').
 *
 * Who gets what:
 *  - a new customer message: the assignee; an unassigned chat -> everyone who reads chats
 *  - a follow-up reminder: whoever set it (everyone if unknown)
 *  - AI hand-over: everyone who reads chats
 *  - a chat assigned to you: you
 * The service worker shows a notification only when no app window is visible, and one per chat
 * (same tag), so an open dashboard is never spammed.
 */
'use strict';

const webpush = require('web-push');
const { query } = require('../database/db-pg');
const { hasTable } = require('../database/schema-cache');
const { hasPermission } = require('../auth/permissions');

let vapid = null;

const loadKeys = async () => {
    if (vapid) return vapid;
    if (process.env.WEB_PUSH_PUBLIC_KEY && process.env.WEB_PUSH_PRIVATE_KEY) {
        vapid = { publicKey: process.env.WEB_PUSH_PUBLIC_KEY, privateKey: process.env.WEB_PUSH_PRIVATE_KEY };
    } else {
        const { rows } = await query("SELECT value FROM app_settings WHERE key = 'web_push_vapid'");
        if (rows[0]) {
            try { vapid = JSON.parse(rows[0].value); } catch (e) { vapid = null; }
        }
        if (!vapid || !vapid.publicKey || !vapid.privateKey) {
            const keys = webpush.generateVAPIDKeys();
            await query(
                `INSERT INTO app_settings (key, value) VALUES ('web_push_vapid', $1)
                 ON CONFLICT (key) DO NOTHING`,
                [JSON.stringify(keys)]
            );
            // another process may have won the race: read what is stored
            const again = await query("SELECT value FROM app_settings WHERE key = 'web_push_vapid'");
            vapid = JSON.parse(again.rows[0].value);
        }
    }
    webpush.setVapidDetails(process.env.WEB_PUSH_SUBJECT || 'mailto:admin@localhost', vapid.publicKey, vapid.privateKey);
    return vapid;
};

const publicKey = async () => (await loadKeys()).publicKey;

const isValidSubscription = (sub) => !!(sub && typeof sub.endpoint === 'string' && /^https:\/\//.test(sub.endpoint)
    && sub.endpoint.length < 1000 && sub.keys && typeof sub.keys.p256dh === 'string' && typeof sub.keys.auth === 'string');

const subscribe = async ({ userId, subscription, userAgent }) => {
    if (!isValidSubscription(subscription)) {
        const e = new Error('Invalid push subscription'); e.status = 400; throw e;
    }
    await query(
        `INSERT INTO push_subscriptions (user_id, endpoint, keys, user_agent) VALUES ($1, $2, $3::jsonb, $4)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, keys = EXCLUDED.keys, user_agent = EXCLUDED.user_agent`,
        [userId, subscription.endpoint, JSON.stringify({ p256dh: subscription.keys.p256dh, auth: subscription.keys.auth }), String(userAgent || '').slice(0, 300)]
    );
    return { subscribed: true };
};

const unsubscribe = async ({ userId, endpoint }) => {
    const res = await query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [String(endpoint || ''), userId]);
    return { removed: res.rowCount };
};

const send = async (sub, payload) => {
    try {
        await webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, JSON.stringify(payload), { TTL: 3600, urgency: 'high' });
        await query('UPDATE push_subscriptions SET last_used_at = NOW() WHERE id = $1', [sub.id]);
        return true;
    } catch (e) {
        if (e && (e.statusCode === 404 || e.statusCode === 410)) {
            await query('DELETE FROM push_subscriptions WHERE id = $1', [sub.id]); // browser dropped it
        } else {
            console.warn('[Push] send failed:', (e && (e.statusCode || e.message)) || e);
        }
        return false;
    }
};

/** @param {string[]|null} userIds null = everyone who may read chats */
const notify = async (userIds, payload) => {
    if (!(await hasTable('push_subscriptions'))) return 0;
    const { rows } = await query(
        `SELECT ps.id, ps.endpoint, ps.keys, u.role FROM push_subscriptions ps JOIN users u ON u.id = ps.user_id
          WHERE u.status = 'active' AND ($1::uuid[] IS NULL OR ps.user_id = ANY($1::uuid[]))`,
        [userIds && userIds.length ? userIds : null]
    );
    const targets = rows.filter((r) => hasPermission(r.role, 'chat.view'));
    if (!targets.length) return 0;
    await loadKeys();
    const results = await Promise.all(targets.map((s) => send(s, payload)));
    return results.filter(Boolean).length;
};

/** New customer message: the assignee, or everyone when nobody has the chat. */
const notifyIncoming = async ({ chatKey, name, text }) => {
    let assignee = null;
    try {
        const { rows } = await query('SELECT assigned_to FROM conversations WHERE chat_key = $1', [chatKey]);
        assignee = rows[0] ? rows[0].assigned_to : null;
    } catch (e) { /* before the chat-workspace migration */ }
    return notify(assignee ? [assignee] : null, {
        type: 'message', chatKey, tag: `chat-${chatKey}`,
        title: name || chatKey, body: String(text || '📎 Media').slice(0, 140),
    });
};

module.exports = { publicKey, subscribe, unsubscribe, notify, notifyIncoming, isValidSubscription };
