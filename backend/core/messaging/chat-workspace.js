/**
 * chat-workspace.js — team inbox tools (message-section Phase 2).
 *
 *  - Assignment: one staff member owns a chat. Anyone who may send can take a chat or give it up;
 *    only `chat.assign` (managers) may give a chat to someone else or take it from someone.
 *  - Internal notes inside a chat (never sent to WhatsApp).
 *  - Follow-up reminder ("snooze"): the chat leaves the inbox until the time is due or the customer
 *    writes again; then it comes back and staff get a reminder.
 *  - Message search across chats (or inside one chat).
 */
'use strict';

const { query } = require('../database/db-pg');
const { hasPermission } = require('../auth/permissions');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[0-9-]{6,60}$|^status-updates$/;

class WorkspaceError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

const cleanKey = (key) => {
    const k = String(key || '').trim();
    if (!KEY_RE.test(k)) throw new WorkspaceError('Invalid chat');
    return k;
};

/** Active users who can read chats (for the assignee picker). */
const listAgents = async () => {
    const { rows } = await query("SELECT id, name, role FROM users WHERE status = 'active' ORDER BY name");
    return rows.filter((u) => hasPermission(u.role, 'chat.view')).map((u) => ({ id: u.id, name: u.name, role: u.role }));
};

/**
 * @param {{ chatKey: string, assigneeId: string|null, actor: { userId: string, role: string } }} p
 * @returns {Promise<{ chat_key: string, assigned_to: string|null, assignee_name: string|null }>}
 */
const assign = async ({ chatKey, assigneeId, actor }) => {
    const key = cleanKey(chatKey);
    const target = assigneeId === null || assigneeId === undefined || assigneeId === '' ? null : String(assigneeId);
    if (target !== null && !UUID_RE.test(target)) throw new WorkspaceError('Invalid user');
    const manager = hasPermission(actor.role, 'chat.assign');

    const cur = await query('SELECT assigned_to FROM conversations WHERE chat_key = $1', [key]);
    if (!cur.rows[0]) throw new WorkspaceError('Chat not found', 404);
    const current = cur.rows[0].assigned_to;

    if (!manager) {
        // staff: take an unassigned chat (or keep your own), or give up your own chat
        const takingSelf = target === actor.userId && (current === null || current === actor.userId);
        const releasingOwn = target === null && current === actor.userId;
        if (!takingSelf && !releasingOwn) {
            throw new WorkspaceError(current && current !== actor.userId
                ? 'This chat belongs to someone else. Ask a manager to reassign it.'
                : 'Only managers can assign chats to other staff.', 403);
        }
    }
    if (target !== null) {
        const u = await query("SELECT role FROM users WHERE id = $1 AND status = 'active'", [target]);
        if (!u.rows[0] || !hasPermission(u.rows[0].role, 'chat.view')) throw new WorkspaceError('That user cannot handle chats');
    }
    const { rows } = await query(
        `UPDATE conversations cv SET assigned_to = $2::uuid, assigned_at = CASE WHEN $2::uuid IS NULL THEN NULL ELSE NOW() END, updated_at = NOW()
          WHERE chat_key = $1
         RETURNING chat_key, assigned_to, (SELECT name FROM users WHERE id = cv.assigned_to) AS assignee_name`,
        [key, target]
    );
    return rows[0];
};

// ── Notes ──────────────────────────────────────────────────────────────────────────────────
const listNotes = async (chatKey) => {
    const { rows } = await query(
        'SELECT id, chat_key, user_id, user_name, body, created_at FROM chat_notes WHERE chat_key = $1 ORDER BY created_at, id LIMIT 500',
        [cleanKey(chatKey)]
    );
    return rows;
};

const addNote = async ({ chatKey, body, actor }) => {
    const text = String(body || '').trim();
    if (!text) throw new WorkspaceError('The note is empty');
    if (text.length > 4000) throw new WorkspaceError('The note is too long (max 4000 characters)');
    const u = await query('SELECT name FROM users WHERE id = $1', [actor.userId]);
    const { rows } = await query(
        `INSERT INTO chat_notes (chat_key, user_id, user_name, body) VALUES ($1, $2, $3, $4)
         RETURNING id, chat_key, user_id, user_name, body, created_at`,
        [cleanKey(chatKey), actor.userId, (u.rows[0] && u.rows[0].name) || null, text]
    );
    return rows[0];
};

/** Authors delete their own notes; managers (chat.assign) any note. */
const deleteNote = async ({ id, actor }) => {
    const n = parseInt(id, 10);
    if (!Number.isInteger(n) || n <= 0) throw new WorkspaceError('Invalid note');
    const { rows } = await query('SELECT id, chat_key, user_id FROM chat_notes WHERE id = $1', [n]);
    if (!rows[0]) throw new WorkspaceError('Note not found', 404);
    if (rows[0].user_id !== actor.userId && !hasPermission(actor.role, 'chat.assign')) {
        throw new WorkspaceError('You can only delete your own notes', 403);
    }
    await query('DELETE FROM chat_notes WHERE id = $1', [n]);
    return rows[0];
};

// ── Follow-up reminder (snooze) ────────────────────────────────────────────────────────────
const MAX_SNOOZE_DAYS = 90;

const snooze = async ({ chatKey, until, note, actor }) => {
    const key = cleanKey(chatKey);
    let when = null;
    if (until) {
        when = new Date(until);
        if (Number.isNaN(when.getTime())) throw new WorkspaceError('Invalid time');
        if (when.getTime() < Date.now() + 60 * 1000) throw new WorkspaceError('Pick a time at least a minute from now');
        if (when.getTime() > Date.now() + MAX_SNOOZE_DAYS * 86400000) throw new WorkspaceError(`At most ${MAX_SNOOZE_DAYS} days ahead`);
    }
    const { rows } = await query(
        `UPDATE conversations SET snoozed_until = $2, snooze_note = $3, snoozed_by = CASE WHEN $2::timestamptz IS NULL THEN NULL ELSE $4::uuid END,
                updated_at = NOW()
          WHERE chat_key = $1
         RETURNING chat_key, snoozed_until, snooze_note`,
        [key, when ? when.toISOString() : null, when && note ? String(note).trim().slice(0, 300) || null : null, actor.userId]
    );
    if (!rows[0]) throw new WorkspaceError('Chat not found', 404);
    return rows[0];
};

/** Reminders that are due now: clears them and returns what to announce. */
const takeDueReminders = async () => {
    const { rows } = await query(
        `WITH due AS (
            SELECT chat_key, snooze_note, snoozed_by FROM conversations
             WHERE snoozed_until IS NOT NULL AND snoozed_until <= NOW()
             ORDER BY snoozed_until LIMIT 200 FOR UPDATE SKIP LOCKED)
         UPDATE conversations cv SET snoozed_until = NULL, snooze_note = NULL, snoozed_by = NULL, updated_at = NOW()
           FROM due WHERE cv.chat_key = due.chat_key
         RETURNING cv.chat_key, due.snooze_note AS note, due.snoozed_by AS user_id,
                   coalesce((SELECT name FROM customers WHERE number = cv.chat_key), cv.name, cv.chat_key) AS name`
    );
    return rows;
};

/** The customer wrote again: a snoozed chat comes back at once. */
const wakeOnIncoming = async (chatKey) => {
    const res = await query(
        `UPDATE conversations SET snoozed_until = NULL, snooze_note = NULL, snoozed_by = NULL, updated_at = NOW()
          WHERE chat_key = $1 AND snoozed_until IS NOT NULL RETURNING chat_key`,
        [String(chatKey || '')]
    );
    return res.rowCount > 0;
};

// ── Message search ─────────────────────────────────────────────────────────────────────────
const searchMessages = async ({ q, chatKey = null, limit = 50 }) => {
    const term = String(q || '').trim();
    if (term.length < 2) throw new WorkspaceError('Type at least 2 characters');
    const size = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 100);
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const params = [like];
    const where = ['m.text ILIKE $1', 'wa_source_visible(m.chat_kind, m.number)'];
    if (chatKey) { params.push(cleanKey(chatKey)); where.push(`m.number = $${params.length}`); }
    params.push(size);
    const { rows } = await query(
        `SELECT m.id, m.number, m.text, m.type, m.timestamp, m.whatsapp_id, m.chat_kind,
                coalesce(c.name, ws.name, cv.name, m.number) AS chat_name
           FROM messages m
           LEFT JOIN customers c ON c.number = m.number AND m.chat_kind = 'direct'
           LEFT JOIN wa_sources ws ON ws.chat_key = m.number AND m.chat_kind <> 'direct'
           LEFT JOIN conversations cv ON cv.chat_key = m.number
          WHERE ${where.join(' AND ')}
          ORDER BY m.timestamp DESC NULLS LAST, m.id DESC
          LIMIT $${params.length}`,
        params
    );
    return rows;
};

module.exports = {
    WorkspaceError,
    listAgents,
    assign,
    listNotes,
    addNote,
    deleteNote,
    snooze,
    takeDueReminders,
    wakeOnIncoming,
    searchMessages,
};
