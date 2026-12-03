'use strict';
/**
 * Audience guard (2026-12-03): who a campaign leaves out, and when a campaign must stop for safety.
 * Both follow the campaign policy (core/messaging/campaign-policy.js, Settings › Campaign Rules).
 *
 * exclusions(): for the numbers of a campaign, the ones to skip and why
 *   frequency_cap   got campaigns within the policy's windows (e.g. 1 in 7 days, 3 in 30 days); a follow-up
 *                   counts as part of its first campaign, and the campaign itself never counts
 *   recent_order    ordered within N days
 *   active_chat     wrote to us within N hours (a person is already talking to them)
 *   Numbers in an exempt group or with an exempt tag are never left out by these rules.
 *   (The send blocklist — STOP, not on WhatsApp, staff — is checked separately and always applies.)
 *
 * health(): sends of this campaign since `since` → shares of failed, "not on WhatsApp" and STOP replies;
 *   returns the first limit that is passed, or null. Engines check it every `check_every` sends.
 */
const { many, one } = require('../repositories/base');

const SKIP_LABELS = {
    frequency_cap: 'got another campaign recently',
    recent_order: 'ordered recently',
    active_chat: 'is chatting with you right now',
};

const cleanPhones = (phones) => [...new Set((phones || []).map((p) => String(p || '').replace(/\D/g, '')).filter(Boolean))];

/** Map phone → reason for the numbers this campaign must leave out (empty when the rules are off). */
const exclusions = async ({ campaignId = null, phones, policy }, ctx) => {
    const out = new Map();
    const f = policy && policy.frequency;
    const list = cleanPhones(phones);
    if (!f || !f.enabled || list.length === 0) return out;
    const cid = Number.isInteger(parseInt(campaignId, 10)) ? parseInt(campaignId, 10) : null;

    // Exempt: in an exempt group, or with an exempt tag
    let exempt = new Set();
    if (f.exempt_group_ids.length || f.exempt_tags.length) {
        const rows = await many(
            `SELECT DISTINCT c.number FROM customers c
              WHERE c.number = ANY($1::text[])
                AND (EXISTS (SELECT 1 FROM contact_groups cg WHERE cg.contact_id = c.id AND cg.group_id = ANY($2::int[]))
                     OR (jsonb_typeof(c.tags) = 'array' AND c.tags ?| $3::text[]))`,
            [list, f.exempt_group_ids, f.exempt_tags],
            ctx,
        );
        exempt = new Set(rows.map((r) => r.number));
    }
    const candidates = list.filter((p) => !exempt.has(p));
    if (candidates.length === 0) return out;

    // Frequency: campaigns (a follow-up counts as its first campaign) this number got in each window
    for (const rule of f.rules) {
        const rows = await many(
            `SELECT r.phone
               FROM campaign_recipients r
               JOIN campaigns c ON c.id = r.campaign_id
              WHERE r.phone = ANY($1::text[]) AND r.sent_at IS NOT NULL
                AND r.sent_at > now() - ($2 || ' days')::interval
                AND ($3::int IS NULL OR coalesce(c.parent_campaign_id, c.id) <> $3::int)
              GROUP BY r.phone
             HAVING count(DISTINCT coalesce(c.parent_campaign_id, c.id)) >= $4`,
            [candidates, String(rule.days), cid, rule.max],
            ctx,
        );
        for (const r of rows) if (!out.has(r.phone)) out.set(r.phone, 'frequency_cap');
    }

    if (f.skip_recent_order_days > 0) {
        const rows = await many(
            `SELECT DISTINCT customer_number AS phone FROM orders
              WHERE customer_number = ANY($1::text[]) AND created_at > now() - ($2 || ' days')::interval`,
            [candidates, String(f.skip_recent_order_days)],
            ctx,
        );
        for (const r of rows) if (!out.has(r.phone)) out.set(r.phone, 'recent_order');
    }

    if (f.skip_active_chat_hours > 0) {
        const rows = await many(
            `SELECT DISTINCT number AS phone FROM messages
              WHERE number = ANY($1::text[]) AND type = 'received' AND timestamp > now() - ($2 || ' hours')::interval`,
            [candidates, String(f.skip_active_chat_hours)],
            ctx,
        );
        for (const r of rows) if (!out.has(r.phone)) out.set(r.phone, 'active_chat');
    }
    return out;
};

/**
 * Safety check for one campaign. Counts outcomes recorded since `since` (a Date): failed, unconfirmed,
 * sent/delivered/read, "not on WhatsApp" skips, STOP replies. Returns { rule, rate, limit, message } for the
 * first limit passed (once at least min_sample sends were made), else null.
 */
const health = async ({ campaignId, policy, since }, ctx) => {
    const s = policy && policy.safety;
    const cid = parseInt(campaignId, 10);
    if (!s || !s.enabled || !Number.isInteger(cid)) return null;
    const row = await one(
        `SELECT count(*) FILTER (WHERE status IN ('sent', 'delivered', 'read', 'failed', 'unconfirmed')
                                    OR (status = 'skipped' AND skip_reason = 'not_on_whatsapp'))::int AS attempts,
                count(*) FILTER (WHERE status IN ('failed', 'unconfirmed'))::int AS failed,
                count(*) FILTER (WHERE status = 'skipped' AND skip_reason = 'not_on_whatsapp')::int AS not_on_wa,
                count(*) FILTER (WHERE status IN ('sent', 'delivered', 'read'))::int AS sent,
                count(*) FILTER (WHERE opted_out_at IS NOT NULL AND opted_out_at >= $2)::int AS opted_out
           FROM campaign_recipients WHERE campaign_id = $1 AND created_at >= $2`,
        [cid, since instanceof Date ? since.toISOString() : new Date(0).toISOString()],
        ctx,
    );
    if (!row || row.attempts < s.min_sample) return null;
    const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : 0);
    const checks = [
        { rule: 'fail_rate', rate: pct(row.failed, row.attempts), limit: s.max_fail_rate, what: 'failed or unconfirmed' },
        { rule: 'not_on_whatsapp_rate', rate: pct(row.not_on_wa, row.attempts), limit: s.max_not_on_whatsapp_rate, what: 'not on WhatsApp' },
        { rule: 'opt_out_rate', rate: pct(row.opted_out, row.sent), limit: s.max_opt_out_rate, what: 'replied STOP' },
    ];
    const hit = checks.find((c) => c.rate > c.limit);
    if (!hit) return null;
    return {
        ...hit,
        attempts: row.attempts,
        message: `Safety pause: ${hit.rate}% of the last ${row.attempts} sends ${hit.what} (limit ${hit.limit}%). Check the list and the message, then resume.`,
    };
};

/**
 * After a safety pause with action "pause_and_lower_limit": lowers Settings › daily limit by the policy's
 * percentage (logged in audit_logs). Returns the new limit, or null.
 */
const lowerDailyLimit = async ({ policy, campaignId, reason }, ctx) => {
    if (!policy || policy.safety.action !== 'pause_and_lower_limit') return null;
    const row = await one("SELECT value FROM app_settings WHERE key = 'daily_limit'", [], ctx);
    const current = parseInt(row && row.value, 10) || 600;
    const next = Math.max(10, Math.floor((current * policy.safety.lower_limit_percent) / 100));
    await one(
        `INSERT INTO app_settings (key, value) VALUES ('daily_limit', $1)
         ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value RETURNING key`,
        [String(next)],
        ctx,
    );
    await one(
        `INSERT INTO audit_logs (action, resource, resource_id, details)
         VALUES ('campaign_policy.auto_lower_limit', 'campaign_policy', $1, $2) RETURNING id`,
        [String(campaignId), JSON.stringify({ from: current, to: next, reason })],
        ctx,
    ).catch(() => { });
    return next;
};

module.exports = { exclusions, health, lowerDailyLimit, SKIP_LABELS };
