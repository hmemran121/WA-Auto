'use strict';
/**
 * Follow-up sequences (2026-12-03): messages sent automatically after a campaign to the people it reached,
 * step by step, until they reply / order / say STOP.
 *
 * sequence = { name, enabled, steps: [step], stop_on: { reply, order, tags: [] } }
 * step     = { condition, wait_hours, message, template_id?, attachments? }
 *   condition  no_reply        reached, has not written to us since the campaign
 *              read_no_reply   saw a campaign message, has not written
 *              not_read        has not seen any campaign message, has not written
 *              any             everyone still in the sequence (stop_on still applies)
 *   wait_hours after the campaign message (step 1) or the previous follow-up (later steps)
 * STOP replies (send blocklist) always end the sequence for that person.
 */
const { one, many, query } = require('./base');

const CONDITIONS = ['no_reply', 'read_no_reply', 'not_read', 'any'];
const MAX_STEPS = 5;

class FollowupError extends Error {}

const tagWord = (t) => String(t || '').trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 30);

/** Validated sequence (throws FollowupError with a readable message). */
const validate = (input) => {
    const s = input || {};
    const name = String(s.name || '').trim();
    if (!name || name.length > 150) throw new FollowupError('Name is required (max 150 characters)');
    if (!Array.isArray(s.steps) || s.steps.length === 0) throw new FollowupError('Add at least one step');
    if (s.steps.length > MAX_STEPS) throw new FollowupError(`At most ${MAX_STEPS} steps`);
    const steps = s.steps.map((st, i) => {
        const where = `Step ${i + 1}`;
        if (!st || !CONDITIONS.includes(st.condition)) throw new FollowupError(`${where}: choose who gets it`);
        const wait = Number(st.wait_hours);
        if (!Number.isFinite(wait) || wait < 1 || wait > 24 * 60) throw new FollowupError(`${where}: wait must be 1 hour to 60 days`);
        const message = String(st.message || '').trim();
        const templateId = st.template_id ? parseInt(st.template_id, 10) : null;
        if (!message && !templateId) throw new FollowupError(`${where}: write a message or pick a template`);
        if (message.length > 4000) throw new FollowupError(`${where}: message is too long`);
        const attachments = Array.isArray(st.attachments)
            ? st.attachments.filter((a) => a && typeof a.url === 'string').slice(0, 5).map((a) => ({ url: a.url, type: a.type || null, name: a.name || null }))
            : [];
        return { condition: st.condition, wait_hours: Math.round(wait), message, template_id: Number.isInteger(templateId) ? templateId : null, attachments };
    });
    const st = s.stop_on || {};
    return {
        name,
        enabled: s.enabled !== false,
        steps,
        stop_on: {
            reply: st.reply !== false,
            order: st.order !== false,
            tags: Array.isArray(st.tags) ? [...new Set(st.tags.map(tagWord).filter(Boolean))].slice(0, 20) : [],
        },
    };
};

const list = async (ctx) => many(
    `SELECT s.*, (SELECT count(*)::int FROM campaigns c WHERE c.followup_sequence_id = s.id) AS campaign_count
       FROM followup_sequences s ORDER BY s.id DESC`, [], ctx);

const get = async (id, ctx) => one('SELECT * FROM followup_sequences WHERE id = $1', [parseInt(id, 10)], ctx);

const create = async (input, userId = null, ctx) => {
    const v = validate(input);
    return one(
        `INSERT INTO followup_sequences (name, enabled, steps, stop_on, created_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING *`,
        [v.name, v.enabled, JSON.stringify(v.steps), JSON.stringify(v.stop_on), userId],
        ctx,
    );
};

const update = async (id, input, ctx) => {
    const v = validate(input);
    return one(
        `UPDATE followup_sequences SET name = $2, enabled = $3, steps = $4, stop_on = $5, updated_at = now()
          WHERE id = $1 RETURNING *`,
        [parseInt(id, 10), v.name, v.enabled, JSON.stringify(v.steps), JSON.stringify(v.stop_on)],
        ctx,
    );
};

const setEnabled = async (id, enabled, ctx) => one(
    'UPDATE followup_sequences SET enabled = $2, updated_at = now() WHERE id = $1 RETURNING *', [parseInt(id, 10), !!enabled], ctx);

/** Campaigns that use it keep running without follow-ups (followup_sequence_id becomes NULL). */
const remove = async (id, ctx) => (await query('DELETE FROM followup_sequences WHERE id = $1', [parseInt(id, 10)], ctx)).rowCount > 0;

// ── Runner queries ──────────────────────────────────────────────────────────────────────────────
/** Finished campaigns (last 60 days, not follow-up runs) with an enabled sequence. */
const campaignsWithFollowups = async (ctx) => many(
    `SELECT c.*, s.steps AS seq_steps, s.stop_on AS seq_stop_on, s.name AS seq_name
       FROM campaigns c JOIN followup_sequences s ON s.id = c.followup_sequence_id
      WHERE s.enabled AND c.parent_campaign_id IS NULL AND c.status = 'completed'
        AND c.created_at > now() - interval '60 days'
      ORDER BY c.id`, [], ctx);

/**
 * Stops the sequence for people who replied / ordered / have a stop tag / are blocklisted since the
 * campaign reached them. Returns the number of rows stopped.
 */
const applyStops = async (campaignId, stopOn, ctx) => {
    const rules = [
        ["'opted_out'", `(r.opted_out_at IS NOT NULL OR EXISTS (SELECT 1 FROM send_blocklist b WHERE b.phone = r.phone AND b.reason IN ('opt_out', 'manual')))`],
    ];
    if (stopOn.reply) rules.push(["'replied'", "EXISTS (SELECT 1 FROM messages m WHERE m.number = r.phone AND m.type = 'received' AND m.timestamp > r.sent_at)"]);
    if (stopOn.order) rules.push(["'ordered'", "EXISTS (SELECT 1 FROM orders o WHERE o.customer_number = r.phone AND o.created_at > r.sent_at AND coalesce(o.status, '') <> 'cancelled')"]);
    const params = [campaignId];
    if (stopOn.tags && stopOn.tags.length) {
        params.push(stopOn.tags);
        rules.push(["'tag'", "EXISTS (SELECT 1 FROM customers cu WHERE cu.number = r.phone AND jsonb_typeof(cu.tags) = 'array' AND cu.tags ?| $2::text[])"]);
    }
    const reason = `CASE ${rules.map(([label, cond]) => `WHEN ${cond} THEN ${label}`).join(' ')} END`;
    const res = await query(
        `UPDATE campaign_recipients r SET followup_stopped = ${reason}, updated_at = now()
          WHERE r.campaign_id = $1 AND r.followup_stopped IS NULL AND r.sent_at IS NOT NULL
            AND (${rules.map(([, cond]) => cond).join(' OR ')})`,
        params,
        ctx,
    );
    return res.rowCount;
};

/**
 * Atomically takes the recipients due for step `step` (1-based) and moves them to it, so a recipient is never
 * given the same follow-up twice. Returns [{ phone, name }].
 */
const claimDue = async ({ campaignId, step, condition, waitHours, limit = 1000 }, ctx) => {
    const seen = "EXISTS (SELECT 1 FROM campaign_recipients x JOIN campaigns xc ON xc.id = x.campaign_id WHERE x.phone = r.phone AND (xc.id = r.campaign_id OR xc.parent_campaign_id = r.campaign_id) AND x.read_at IS NOT NULL)";
    const wrote = "EXISTS (SELECT 1 FROM messages m WHERE m.number = r.phone AND m.type = 'received' AND m.timestamp > r.sent_at)";
    const cond = {
        no_reply: `NOT ${wrote}`,
        read_no_reply: `${seen} AND NOT ${wrote}`,
        not_read: `NOT ${seen} AND NOT ${wrote}`,
        any: 'true',
    }[condition] || 'false';
    return many(
        `UPDATE campaign_recipients r SET followup_step = $2, followup_last_at = now(), updated_at = now()
          WHERE r.id IN (
              SELECT r.id FROM campaign_recipients r
               WHERE r.campaign_id = $1 AND r.followup_step = $2 - 1 AND r.followup_stopped IS NULL
                 AND r.sent_at IS NOT NULL AND r.status IN ('sent', 'delivered', 'read', 'unconfirmed')
                 AND coalesce(r.followup_last_at, r.sent_at) <= now() - ($3 || ' hours')::interval
                 AND ${cond}
               ORDER BY r.id LIMIT $4
               FOR UPDATE SKIP LOCKED)
            AND r.followup_step = $2 - 1
          RETURNING r.phone, r.name`,
        [campaignId, step, String(waitHours), limit],
        ctx,
    );
};

/** Per-step progress of one campaign: how many reached each step and why people stopped. */
const progress = async (campaignId, ctx) => many(
    `SELECT followup_step AS step, followup_stopped AS stopped, count(*)::int AS n
       FROM campaign_recipients WHERE campaign_id = $1 AND sent_at IS NOT NULL
      GROUP BY 1, 2 ORDER BY 1, 2`, [parseInt(campaignId, 10)], ctx);

module.exports = {
    validate, list, get, create, update, setEnabled, remove,
    campaignsWithFollowups, applyStops, claimDue, progress,
    FollowupError, CONDITIONS, MAX_STEPS,
};
