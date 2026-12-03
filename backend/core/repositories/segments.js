'use strict';
/**
 * Rule-based groups (2026-12-03): a group with `rules` gets its members from the rules every time it is
 * used (campaign target, contacts page, follow-ups), so it stays current: a customer who orders drops out of
 * "interested, no order", a new reply drops in.
 *
 * rules = { match: 'all' | 'any', conditions: [ { field, op, value?, campaign_id?, days? } ] }
 *   tag        has | not_has                        value: tag
 *   stage      is | is_not                          value: lead / prospect / customer / …
 *   city       is | contains                        value: text
 *   campaign   replied | read_no_reply | not_read | received | opted_out   campaign_id?: id (any campaign
 *              when empty), days?: only campaigns sent in the last N days
 *   order      none | within_days | not_within_days | at_least             value: days or count
 *   chat       wrote_within_days | silent_for_days                        value: days (customer messages)
 *   group      in | not_in                          value: group id (its saved members only)
 *   created    within_days                          value: days
 * Everything is whitelisted and parameterised: unknown fields / operators are rejected.
 */
const { one, many } = require('./base');

const MAX_CONDITIONS = 20;
const FIELDS = {
    tag: ['has', 'not_has'],
    stage: ['is', 'is_not'],
    city: ['is', 'contains'],
    campaign: ['replied', 'read_no_reply', 'not_read', 'received', 'opted_out'],
    order: ['none', 'within_days', 'not_within_days', 'at_least'],
    chat: ['wrote_within_days', 'silent_for_days'],
    group: ['in', 'not_in'],
    created: ['within_days'],
};

class RuleError extends Error {}

const posInt = (v, max, what) => {
    const n = parseInt(v, 10);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new RuleError(`${what} must be a number from 1 to ${max}`);
    return n;
};
const text = (v, what) => {
    const s = String(v ?? '').trim();
    if (!s || s.length > 100) throw new RuleError(`${what} is required (max 100 characters)`);
    return s;
};
const tagWord = (t) => String(t || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 30);

/** Validated copy of the rules (throws RuleError with a readable message). */
const validate = (rules) => {
    if (!rules || typeof rules !== 'object' || !Array.isArray(rules.conditions)) throw new RuleError('Rules need a list of conditions');
    if (rules.conditions.length === 0) throw new RuleError('Add at least one condition');
    if (rules.conditions.length > MAX_CONDITIONS) throw new RuleError(`At most ${MAX_CONDITIONS} conditions`);
    const conditions = rules.conditions.map((c, i) => {
        const where = `Condition ${i + 1}`;
        if (!c || !FIELDS[c.field]) throw new RuleError(`${where}: unknown field`);
        if (!FIELDS[c.field].includes(c.op)) throw new RuleError(`${where}: unknown operator for ${c.field}`);
        const out = { field: c.field, op: c.op };
        switch (c.field) {
            case 'tag': { const t = tagWord(c.value); if (!t) throw new RuleError(`${where}: tag is required`); out.value = t; break; }
            case 'stage': case 'city': out.value = text(c.value, `${where}: value`); break;
            case 'campaign':
                if (c.campaign_id !== undefined && c.campaign_id !== null && c.campaign_id !== '') out.campaign_id = posInt(c.campaign_id, 2147483647, `${where}: campaign`);
                if (c.days !== undefined && c.days !== null && c.days !== '') out.days = posInt(c.days, 3650, `${where}: days`);
                break;
            case 'order':
                if (c.op !== 'none') out.value = posInt(c.value, c.op === 'at_least' ? 100000 : 3650, `${where}: value`);
                break;
            case 'chat': case 'created': out.value = posInt(c.value, 3650, `${where}: days`); break;
            case 'group': out.value = posInt(c.value, 2147483647, `${where}: group`); break;
            default: break;
        }
        return out;
    });
    return { match: rules.match === 'any' ? 'any' : 'all', conditions };
};

/** SQL WHERE (over customers c) and its parameters for validated rules; $ numbering starts after `offset`. */
const compile = (rules, offset = 0) => {
    const r = validate(rules);
    const params = [];
    const p = (v) => { params.push(v); return `$${offset + params.length}`; };
    const parts = r.conditions.map((c) => {
        switch (c.field) {
            case 'tag': {
                const has = `(jsonb_typeof(c.tags) = 'array' AND c.tags ? ${p(c.value)})`;
                return c.op === 'has' ? has : `NOT ${has}`;
            }
            case 'stage': return c.op === 'is' ? `c.lifecycle_stage = ${p(c.value)}` : `c.lifecycle_stage IS DISTINCT FROM ${p(c.value)}`;
            case 'city': return c.op === 'is' ? `lower(c.city) = lower(${p(c.value)})` : `c.city ILIKE '%' || ${p(c.value)} || '%'`;
            case 'campaign': {
                const scope = [
                    'r.phone = c.number',
                    c.campaign_id ? `(r.campaign_id = ${p(c.campaign_id)} OR r.campaign_id IN (SELECT id FROM campaigns WHERE parent_campaign_id = ${p(c.campaign_id)}))` : null,
                    c.days ? `r.sent_at > now() - (${p(String(c.days))} || ' days')::interval` : null,
                ].filter(Boolean).join(' AND ');
                const cond = {
                    replied: 'r.replied_at IS NOT NULL',
                    read_no_reply: "r.status = 'read' AND r.replied_at IS NULL",
                    not_read: "r.status IN ('sent', 'delivered', 'unconfirmed') AND r.replied_at IS NULL",
                    received: 'r.sent_at IS NOT NULL',
                    opted_out: 'r.opted_out_at IS NOT NULL',
                }[c.op];
                return `EXISTS (SELECT 1 FROM campaign_recipients r WHERE ${scope} AND ${cond})`;
            }
            case 'order': {
                const base = "o.customer_number = c.number AND coalesce(o.status, '') NOT IN ('cancelled', 'merged')";
                if (c.op === 'none') return `NOT EXISTS (SELECT 1 FROM orders o WHERE ${base})`;
                if (c.op === 'at_least') return `(SELECT count(*) FROM orders o WHERE ${base}) >= ${p(c.value)}`;
                const recent = `EXISTS (SELECT 1 FROM orders o WHERE ${base} AND o.created_at > now() - (${p(String(c.value))} || ' days')::interval)`;
                return c.op === 'within_days' ? recent : `NOT ${recent}`;
            }
            case 'chat': {
                const wrote = `EXISTS (SELECT 1 FROM messages m WHERE m.number = c.number AND m.type = 'received' AND m.timestamp > now() - (${p(String(c.value))} || ' days')::interval)`;
                return c.op === 'wrote_within_days' ? wrote : `NOT ${wrote}`;
            }
            case 'group': {
                const inG = `EXISTS (SELECT 1 FROM contact_groups cg WHERE cg.contact_id = c.id AND cg.group_id = ${p(c.value)})`;
                return c.op === 'in' ? inG : `NOT ${inG}`;
            }
            case 'created': return `c.created_at > now() - (${p(String(c.value))} || ' days')::interval`;
            default: throw new RuleError('unknown field');
        }
    });
    return { where: `(${parts.join(r.match === 'any' ? ' OR ' : ' AND ')})`, params, rules: r };
};

/** Members of rules (same row shape as groups.getContactsByGroup: customer columns + groupnames / groupids). */
const members = async (rules, { limit = 20000 } = {}, ctx) => {
    const { where, params } = compile(rules);
    params.push(Math.min(Math.max(parseInt(limit, 10) || 20000, 1), 50000));
    return many(
        `SELECT c.*, GROUP_CONCAT(g2.name) AS groupNames, GROUP_CONCAT(g2.id) AS groupIds
           FROM customers c
           LEFT JOIN contact_groups cg2 ON c.id = cg2.contact_id
           LEFT JOIN groups g2 ON cg2.group_id = g2.id
          WHERE ${where}
          GROUP BY c.id
          ORDER BY c.id
          LIMIT $${params.length}`,
        params,
        ctx,
    );
};

/** { count, sample: [{ name, number }] } for a rules preview. */
const preview = async (rules, ctx) => {
    const { where, params } = compile(rules);
    const [row, sample] = await Promise.all([
        one(`SELECT count(*)::int AS n FROM customers c WHERE ${where}`, params, ctx),
        many(`SELECT c.name, c.number FROM customers c WHERE ${where} ORDER BY c.id DESC LIMIT 10`, params, ctx),
    ]);
    return { count: row ? row.n : 0, sample };
};

/** The rules of a group, or null for a normal group (also null while the column does not exist yet). */
const rulesOf = async (groupId, ctx) => {
    try {
        const row = await one('SELECT rules FROM groups WHERE id = $1', [groupId], ctx);
        return row && row.rules && Array.isArray(row.rules.conditions) ? row.rules : null;
    } catch (e) { return null; }
};

const setRules = async (groupId, rules, ctx) => {
    const r = rules ? validate(rules) : null;
    return one('UPDATE groups SET rules = $1 WHERE id = $2 RETURNING id, name, rules', [r ? JSON.stringify(r) : null, groupId], ctx);
};

module.exports = { validate, compile, members, preview, rulesOf, setRules, RuleError, FIELDS, MAX_CONDITIONS };
