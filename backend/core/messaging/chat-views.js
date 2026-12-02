/**
 * chat-views.js — saved inbox filters (message-section Phase 4).
 *
 * A view is a name + a small JSON rule object. Rules are WHITELISTED and turned into SQL here
 * (parameterised; nothing from the client is ever spliced into SQL text). Personal views belong to
 * one user; team views (owner_id NULL) are created and edited by managers (`chat.assign`) and seen by
 * everyone who reads chats.
 *
 * Rule fields (all optional, combined with AND):
 *   unread, waiting, handover, aiPaused, hasDue, hasOpenOrder, includeSnoozed : boolean
 *   assignee        : 'me' | 'none' | 'any' | <user uuid>
 *   kinds           : ['direct' | 'group']
 *   tagsAny         : string[]   (customer has at least one of these tags)
 *   activeWithinDays: 1..365     (last message within N days)
 *   silentForDays   : 1..365     (no message for at least N days)
 */
'use strict';

const { query } = require('../database/db-pg');
const { hasPermission } = require('../auth/permissions');
const { customerDueSql } = require('../ledger/balances');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BOOL_KEYS = ['unread', 'waiting', 'handover', 'aiPaused', 'hasDue', 'hasOpenOrder', 'includeSnoozed'];
const BUILTINS = ['all', 'unread', 'mine', 'unassigned', 'waiting', 'groups', 'snoozed'];
const OPEN_ORDER_STATUSES = ['ai_draft', 'pending', 'processing', 'shipped'];
const MAX_VIEWS_PER_USER = 30;
const MAX_TEAM_VIEWS = 30;

class ViewError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

const intIn = (v, min, max) => {
    const n = parseInt(v, 10);
    return Number.isInteger(n) && n >= min && n <= max ? n : undefined;
};

/** Keeps only known rule fields with valid values. */
const sanitizeRules = (raw) => {
    const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {};
    BOOL_KEYS.forEach((k) => { if (r[k] === true) out[k] = true; });
    if (['me', 'none', 'any'].includes(r.assignee) || (typeof r.assignee === 'string' && UUID_RE.test(r.assignee))) out.assignee = r.assignee;
    if (Array.isArray(r.kinds)) {
        const kinds = [...new Set(r.kinds.filter((k) => k === 'direct' || k === 'group'))];
        if (kinds.length) out.kinds = kinds;
    }
    if (Array.isArray(r.tagsAny)) {
        const tags = [...new Set(r.tagsAny.map((t) => String(t || '').trim().slice(0, 40)).filter(Boolean))].slice(0, 10);
        if (tags.length) out.tagsAny = tags;
    }
    const active = intIn(r.activeWithinDays, 1, 365);
    if (active) out.activeWithinDays = active;
    const silent = intIn(r.silentForDays, 1, 365);
    if (silent) out.silentForDays = silent;
    return out;
};

/**
 * WHERE clauses for sanitized rules. Expects aliases `cv` (conversations) and `cu` (customers joined
 * on the chat key for direct chats). Pushes values into `params`.
 */
const rulesToSql = (rules, params, userId) => {
    const r = sanitizeRules(rules);
    const where = [];
    const p = (v) => { params.push(v); return `$${params.length}`; };
    if (!r.includeSnoozed) where.push('(cv.snoozed_until IS NULL OR cv.snoozed_until <= NOW())');
    if (r.unread) where.push('cv.unread_count > 0');
    if (r.waiting) where.push("cv.last_direction = 'in'");
    if (r.assignee === 'me') {
        if (!userId || !UUID_RE.test(String(userId))) where.push('FALSE');
        else where.push(`cv.assigned_to = ${p(String(userId))}::uuid`);
    } else if (r.assignee === 'none') where.push('cv.assigned_to IS NULL');
    else if (r.assignee === 'any') where.push('cv.assigned_to IS NOT NULL');
    else if (r.assignee) where.push(`cv.assigned_to = ${p(r.assignee)}::uuid`);
    if (r.kinds) where.push(`cv.kind = ANY(${p(r.kinds)}::text[])`);
    if (r.tagsAny) {
        // tags are stored both as "HighValue" (staff) and "#HighValue" (AI tagging rules): match either
        const forms = [...new Set(r.tagsAny.flatMap((t) => [t, t.replace(/^#/, ''), `#${t.replace(/^#/, '')}`]))];
        where.push(`coalesce(cu.tags, '[]'::jsonb) ?| ${p(forms)}::text[]`);
    }
    if (r.activeWithinDays) where.push(`cv.last_message_at >= NOW() - (${p(r.activeWithinDays)}::int * interval '1 day')`);
    if (r.silentForDays) where.push(`(cv.last_message_at IS NULL OR cv.last_message_at < NOW() - (${p(r.silentForDays)}::int * interval '1 day'))`);
    if (r.handover) where.push('coalesce(cu.handover_requested, 0) = 1');
    if (r.aiPaused) where.push('coalesce(cu.ai_paused, 0) = 1');
    if (r.hasDue) where.push(`cu.id IS NOT NULL AND ${customerDueSql('cu')} > 0`);
    if (r.hasOpenOrder) {
        where.push(`EXISTS (SELECT 1 FROM orders o WHERE o.customer_number = cv.chat_key AND o.status = ANY(${p(OPEN_ORDER_STATUSES)}::text[]))`);
    }
    return where;
};

const shape = (row, userId) => ({
    id: Number(row.id),
    name: row.name,
    icon: row.icon,
    rules: row.rules || {},
    position: row.position,
    shared: row.owner_id === null,
    mine: row.owner_id === userId,
    created_at: row.created_at,
});

/** Team views first, then the user's own, each by position. */
const listViews = async (userId) => {
    const { rows } = await query(
        `SELECT id, owner_id, name, icon, rules, position, created_at FROM chat_views
          WHERE owner_id IS NULL OR owner_id = $1
          ORDER BY (owner_id IS NOT NULL), position, id`,
        [userId]
    );
    const prefs = await query("SELECT value FROM user_settings WHERE user_id = $1 AND key = 'inbox_views'", [userId]);
    const value = prefs.rows[0] ? prefs.rows[0].value : {};
    return {
        views: rows.map((r) => shape(r, userId)),
        hiddenBuiltins: Array.isArray(value.hiddenBuiltins) ? value.hiddenBuiltins.filter((b) => BUILTINS.includes(b) && b !== 'all') : [],
    };
};

/** A view the user may use (own or team), or a 404. */
const getView = async (id, userId) => {
    const n = parseInt(id, 10);
    if (!Number.isInteger(n) || n <= 0) throw new ViewError('Invalid filter');
    const { rows } = await query('SELECT * FROM chat_views WHERE id = $1 AND (owner_id IS NULL OR owner_id = $2)', [n, userId]);
    if (!rows[0]) throw new ViewError('Filter not found', 404);
    return rows[0];
};

const cleanName = (name) => {
    const n = String(name || '').trim().slice(0, 60);
    if (!n) throw new ViewError('Give the filter a name');
    return n;
};
const cleanIcon = (icon) => (icon ? String(icon).trim().slice(0, 16) || null : null);

const createView = async ({ actor, name, icon, rules, shared }) => {
    const team = !!shared;
    if (team && !hasPermission(actor.role, 'chat.assign')) throw new ViewError('Only managers can create team filters', 403);
    const clean = sanitizeRules(rules);
    if (!Object.keys(clean).length) throw new ViewError('Choose at least one condition');
    const cnt = await query(
        team ? 'SELECT count(*)::int AS n FROM chat_views WHERE owner_id IS NULL' : 'SELECT count(*)::int AS n FROM chat_views WHERE owner_id = $1',
        team ? [] : [actor.userId]
    );
    if (cnt.rows[0].n >= (team ? MAX_TEAM_VIEWS : MAX_VIEWS_PER_USER)) throw new ViewError('Too many filters; delete one first');
    const { rows } = await query(
        `INSERT INTO chat_views (owner_id, name, icon, rules, position, created_by)
         VALUES ($1, $2, $3, $4::jsonb,
                 (SELECT coalesce(max(position), 0) + 1 FROM chat_views WHERE owner_id IS NOT DISTINCT FROM $1::uuid), $5)
         RETURNING *`,
        [team ? null : actor.userId, cleanName(name), cleanIcon(icon), JSON.stringify(clean), actor.userId]
    );
    return shape(rows[0], actor.userId);
};

const assertCanEdit = (row, actor) => {
    if (row.owner_id === null && !hasPermission(actor.role, 'chat.assign')) throw new ViewError('Only managers can change team filters', 403);
    if (row.owner_id !== null && row.owner_id !== actor.userId) throw new ViewError('Filter not found', 404);
};

const updateView = async ({ id, actor, name, icon, rules }) => {
    const row = await getView(id, actor.userId);
    assertCanEdit(row, actor);
    const clean = rules === undefined ? row.rules : sanitizeRules(rules);
    if (!Object.keys(clean || {}).length) throw new ViewError('Choose at least one condition');
    const { rows } = await query(
        `UPDATE chat_views SET name = $2, icon = $3, rules = $4::jsonb, updated_at = NOW() WHERE id = $1 RETURNING *`,
        [row.id, name === undefined ? row.name : cleanName(name), icon === undefined ? row.icon : cleanIcon(icon), JSON.stringify(clean)]
    );
    return shape(rows[0], actor.userId);
};

const deleteView = async ({ id, actor }) => {
    const row = await getView(id, actor.userId);
    assertCanEdit(row, actor);
    await query('DELETE FROM chat_views WHERE id = $1', [row.id]);
    return { id: Number(row.id), shared: row.owner_id === null };
};

/** New order of the user's own views (team views keep the order a manager gave them). */
const reorderViews = async ({ actor, ids }) => {
    const list = (Array.isArray(ids) ? ids : []).map((x) => parseInt(x, 10)).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
    for (let i = 0; i < list.length; i += 1) {
        // eslint-disable-next-line no-await-in-loop
        await query('UPDATE chat_views SET position = $3 WHERE id = $1 AND owner_id = $2', [list[i], actor.userId, i + 1]);
    }
    return listViews(actor.userId);
};

const savePrefs = async ({ actor, hiddenBuiltins }) => {
    const hidden = [...new Set((Array.isArray(hiddenBuiltins) ? hiddenBuiltins : []).filter((b) => BUILTINS.includes(b) && b !== 'all'))];
    await query(
        `INSERT INTO user_settings (user_id, key, value) VALUES ($1, 'inbox_views', $2::jsonb)
         ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
        [actor.userId, JSON.stringify({ hiddenBuiltins: hidden })]
    );
    return { hiddenBuiltins: hidden };
};

/** How many chats a rule set matches right now (filter builder preview). */
const countMatches = async ({ rules, userId }) => {
    const params = [];
    const where = ['wa_source_visible(cv.kind, cv.chat_key)', ...rulesToSql(rules, params, userId)];
    const { rows } = await query(
        `SELECT count(*)::int AS n FROM conversations cv
           LEFT JOIN customers cu ON cu.number = cv.chat_key AND cv.kind = 'direct'
          WHERE ${where.join(' AND ')}`,
        params
    );
    return rows[0].n;
};

module.exports = {
    ViewError, BUILTINS, sanitizeRules, rulesToSql, listViews, getView, createView, updateView, deleteView,
    reorderViews, savePrefs, countMatches,
};
