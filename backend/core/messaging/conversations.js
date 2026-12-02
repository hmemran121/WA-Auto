/**
 * conversations.js — the inbox list (one row per chat), separate from messages.
 *
 * Filled by the WhatsApp thread index (all 1:1 chats, sorted by activity) and by a trigger on
 * messages. The thread sync never creates customers: a conversation is not a customer.
 */
'use strict';

const { query } = require('../database/db-pg');

const MAX_PAGE = 100;

/**
 * Upsert thread metadata from WhatsApp in one statement.
 * @param {Array<{chatKey:string, jid?:string, name?:string, lastActivityAt?:string, preview?:string,
 *   direction?:'in'|'out', unread?:number, archived?:boolean, pinned?:boolean}>} threads
 * @returns {Promise<number>} rows written
 */
const upsertThreads = async (threads = []) => {
    const rows = threads
        .filter((t) => t && /^\d{6,}$/.test(String(t.chatKey || '')))
        .map((t) => ({
            chat_key: String(t.chatKey),
            jid: t.jid ? String(t.jid).slice(0, 120) : null,
            name: t.name ? String(t.name).slice(0, 255) : null,
            last_message_at: t.lastActivityAt || null,
            preview: t.preview ? String(t.preview).slice(0, 200) : null,
            direction: t.direction === 'out' ? 'out' : (t.direction === 'in' ? 'in' : null),
            unread: Number.isFinite(Number(t.unread)) ? Math.max(0, Number(t.unread)) : 0,
            archived: !!t.archived,
            pinned: !!t.pinned,
        }));
    if (!rows.length) return 0;
    const res = await query(
        `INSERT INTO conversations AS cv (chat_key, jid, kind, name, last_message_at, last_message_preview, last_direction,
                                          unread_count, archived, pinned, wa_synced_at)
         SELECT r.chat_key, r.jid, 'direct', r.name, r.last_message_at, r.preview, r.direction,
                r.unread, r.archived, r.pinned, NOW()
           FROM jsonb_to_recordset($1::jsonb) AS r(chat_key text, jid text, name text, last_message_at timestamptz,
                preview text, direction text, unread int, archived boolean, pinned boolean)
         ON CONFLICT (chat_key) DO UPDATE SET
             jid = coalesce(EXCLUDED.jid, cv.jid),
             name = coalesce(EXCLUDED.name, cv.name),
             last_message_at = greatest(cv.last_message_at, EXCLUDED.last_message_at),
             last_message_preview = CASE WHEN EXCLUDED.last_message_preview IS NOT NULL
                                          AND (cv.last_message_at IS NULL OR EXCLUDED.last_message_at >= cv.last_message_at)
                                         THEN EXCLUDED.last_message_preview ELSE cv.last_message_preview END,
             last_direction = CASE WHEN EXCLUDED.last_direction IS NOT NULL
                                    AND (cv.last_message_at IS NULL OR EXCLUDED.last_message_at >= cv.last_message_at)
                                   THEN EXCLUDED.last_direction ELSE cv.last_direction END,
             unread_count = EXCLUDED.unread_count,   -- WhatsApp is the source of truth for unread
             archived = EXCLUDED.archived,
             pinned = EXCLUDED.pinned,
             wa_synced_at = NOW(),
             updated_at = NOW()`,
        [JSON.stringify(rows)]
    );
    return res.rowCount;
};

// Cursor = activity time in MICROseconds (PostgreSQL precision; a JS Date would drop the µs and
// skip/duplicate rows that share a millisecond) + chat_key as tie-breaker.
const SORT_US = "(extract(epoch FROM coalesce(cv.last_message_at, 'epoch'::timestamptz)) * 1000000)::bigint";
const encodeCursor = (row) => `${row.sort_us}|${row.chat_key}`;
const decodeCursor = (cursor) => {
    const [us, key] = String(cursor || '').split('|');
    return /^\d+$/.test(us || '') && key ? { us, key } : null;
};

// Code may run before migration 1765497600000_chat_workspace (rollout order, or a dev DB that has
// not been migrated yet): the inbox must keep working, just without assignment / snooze.
let workspaceCheck = { value: null, at: 0 };
const hasWorkspaceColumns = async () => {
    if (workspaceCheck.value === true) return true;
    if (workspaceCheck.value === false && Date.now() - workspaceCheck.at < 60000) return false;
    const r = await query("SELECT 1 FROM information_schema.columns WHERE table_name = 'conversations' AND column_name = 'snoozed_until'");
    workspaceCheck = { value: r.rowCount > 0, at: Date.now() };
    return workspaceCheck.value;
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Inbox filters (Phase 2). Snoozed chats are hidden everywhere except the "snoozed" list. */
const FILTERS = Object.freeze(['all', 'unread', 'mine', 'unassigned', 'waiting', 'groups', 'snoozed']);

/**
 * Inbox page, newest activity first (keyset pagination: stable while new messages arrive).
 * @param {{ filter?: string, userId?: string }} opts  filter 'mine' needs the signed-in user's id
 * @returns {Promise<{conversations: object[], nextCursor: string|null}>}
 */
const listConversations = async ({ cursor = null, limit = 50, search = '', kind = null, filter = 'all', userId = null, rules = null } = {}) => {
    const size = Math.min(Math.max(parseInt(limit, 10) || 50, 1), MAX_PAGE);
    const params = [];
    const where = ['wa_source_visible(cv.kind, cv.chat_key)'];
    const ws2 = await hasWorkspaceColumns();
    // a saved view (chat-views.js) replaces the built-in filter
    const f = rules ? 'view' : (FILTERS.includes(filter) ? filter : 'all');
    if (!ws2 && ['mine', 'unassigned', 'snoozed', 'view'].includes(f)) return { conversations: [], nextCursor: null };
    if (f === 'view') where.push(...require('./chat-views').rulesToSql(rules, params, userId));
    else if (!ws2) { /* migration 1765497600000_chat_workspace not applied yet: no assignment / snooze */ }
    else if (f === 'snoozed') where.push('cv.snoozed_until > NOW()');
    else where.push('(cv.snoozed_until IS NULL OR cv.snoozed_until <= NOW())');
    if (f === 'unread') where.push('cv.unread_count > 0');
    if (f === 'unassigned') where.push("cv.assigned_to IS NULL AND cv.kind = 'direct'");
    if (f === 'waiting') where.push("cv.last_direction = 'in' AND cv.kind = 'direct'");
    if (f === 'groups') where.push("cv.kind = 'group'");
    if (f === 'mine') {
        if (!userId || !UUID_RE.test(String(userId))) return { conversations: [], nextCursor: null };
        params.push(String(userId));
        where.push(`cv.assigned_to = $${params.length}::uuid`);
    }
    const c = decodeCursor(cursor);
    if (c) {
        params.push(c.us, c.key);
        where.push(`(${SORT_US} < $${params.length - 1}::bigint
                     OR (${SORT_US} = $${params.length - 1}::bigint AND cv.chat_key > $${params.length}))`);
    }
    const term = String(search || '').trim();
    if (term) {
        params.push(`%${term.toLowerCase()}%`);
        where.push(`(lower(coalesce(cu.name, ws.name, cv.name, '')) LIKE $${params.length} OR cv.chat_key LIKE $${params.length})`);
    }
    if (kind) {
        params.push(String(kind));
        where.push(`cv.kind = $${params.length}`);
    }
    params.push(size + 1);
    const { rows } = await query(
        `SELECT cv.chat_key, cv.jid, cv.kind, cv.last_message_at, cv.last_message_preview, cv.last_direction,
                cv.unread_count, cv.archived, cv.pinned,
                ${ws2 ? 'cv.assigned_to, au.name AS assignee_name, cv.snoozed_until, cv.snooze_note,' : ''}
                coalesce(cu.name, ws.name, cv.name) AS display_name,
                (cu.id IS NOT NULL) AS is_customer,
                ${SORT_US} AS sort_us
           FROM conversations cv
           LEFT JOIN customers cu ON cu.number = cv.chat_key AND cv.kind = 'direct'
           LEFT JOIN wa_sources ws ON ws.chat_key = cv.chat_key AND cv.kind <> 'direct'
           ${ws2 ? 'LEFT JOIN users au ON au.id = cv.assigned_to' : ''}
          WHERE ${where.join(' AND ')}
          ORDER BY sort_us DESC, cv.chat_key ASC
          LIMIT $${params.length}`,
        params
    );
    const hasMore = rows.length > size;
    const page = hasMore ? rows.slice(0, size) : rows;
    return {
        conversations: page.map(({ sort_us, ...r }) => r),
        nextCursor: hasMore ? encodeCursor(page[page.length - 1]) : null,
    };
};

const markRead = async (chatKey) => {
    const res = await query('UPDATE conversations SET unread_count = 0, updated_at = NOW() WHERE chat_key = $1 AND unread_count <> 0', [String(chatKey)]);
    return res.rowCount;
};

module.exports = { upsertThreads, listConversations, markRead, encodeCursor, decodeCursor, FILTERS, hasWorkspaceColumns };
