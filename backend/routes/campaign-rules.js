/**
 * Campaign rules API (2026-12-03):
 *   GET  /api/campaign-policy                 the rules, defaults, warm-up presets, today's warm-up, change log
 *   PUT  /api/campaign-policy                 save the rules (settings.manage; logged in audit_logs)
 *   POST /api/campaigns/estimate              before launch: who is left out and why, how long it will take
 *   POST /api/campaigns/:id/recipients/to-group   put a report filter (e.g. "seen, no reply") into a group
 *   GET/POST/PUT/DELETE /api/followup-sequences    follow-up sequences; GET /api/campaigns/:id/followups progress
 *   POST /api/groups/rules/preview            how many contacts rules match (+ a sample)
 *   POST /api/groups/rule-based               create a rule-based group; PUT /api/groups/:id/rules change its rules
 */
'use strict';

const campaignPolicy = require('../core/messaging/campaign-policy');
const audienceGuard = require('../core/messaging/audience-guard');
const recipients = require('../core/repositories/campaign-recipients');
const followups = require('../core/repositories/followups');
const segments = require('../core/repositories/segments');
const { many } = require('../core/repositories/base');

const bad = (res, msg) => res.status(400).json({ success: false, error: msg });
const fail = (res, e) => {
    if (e instanceof segments.RuleError || e instanceof followups.FollowupError) return bad(res, e.message);
    return res.status(500).json({ success: false, error: e.message });
};

module.exports = function register(app, ctx) {
    const { db, io, phoneFormatter } = ctx;

    // ── Policy ─────────────────────────────────────────────────────────────────────────────────
    app.get('/api/campaign-policy', async (req, res) => {
        try {
            const policy = await campaignPolicy.getPolicy();
            const [quota, history] = await Promise.all([
                db.isDailyLimitReached().catch(() => null),
                campaignPolicy.history(15).catch(() => []),
            ]);
            res.json({
                success: true, policy, defaults: campaignPolicy.normalize({}), presets: campaignPolicy.WARMUP_PRESETS,
                warmupToday: campaignPolicy.warmupToday(policy), quota, history,
            });
        } catch (e) { fail(res, e); }
    });

    app.put('/api/campaign-policy', async (req, res) => {
        try {
            const policy = await campaignPolicy.savePolicy(req.body && req.body.policy ? req.body.policy : req.body, {
                userId: req.user && req.user.userId, tenantId: req.user && req.user.tenantId, ip: req.ip,
            });
            io.emit('campaign_policy_changed');
            res.json({ success: true, policy, warmupToday: campaignPolicy.warmupToday(policy) });
        } catch (e) { fail(res, e); }
    });

    // ── Pre-launch estimate ────────────────────────────────────────────────────────────────────
    app.post('/api/campaigns/estimate', async (req, res) => {
        try {
            const body = req.body || {};
            let raw = [];
            if (Array.isArray(body.phones)) raw = body.phones;
            else if (body.groupId) raw = (await db.getContactsByGroup(body.groupId)).map((c) => c.number);
            else if (body.contactId) {
                const c = (await many('SELECT number FROM customers WHERE id = $1', [parseInt(body.contactId, 10)]))[0];
                raw = c ? [c.number] : [];
            }
            if (raw.length > 50000) return bad(res, 'At most 50,000 numbers per estimate');

            const formatted = raw.map((p) => phoneFormatter.formatNumber(String(p || '')));
            const invalid = formatted.filter((p) => !p || !/^\d{8,15}$/.test(p)).length;
            const valid = formatted.filter((p) => p && /^\d{8,15}$/.test(p));
            const unique = [...new Set(valid)];
            const duplicates = valid.length - unique.length;

            const policy = campaignPolicy.mergeForCampaign(await campaignPolicy.getPolicy(), body.policy);
            const blockedRows = unique.length ? await many(
                `SELECT phone, reason FROM send_blocklist
                  WHERE phone = ANY($1::text[])
                    AND (reason <> 'not_on_whatsapp' OR updated_at > now() - ($2 || ' days')::interval)`,
                [unique, String(policy.tracking.not_on_whatsapp_recheck_days)],
            ) : [];
            const blocked = new Set(blockedRows.map((r) => r.phone));
            const blocklist = { opt_out: 0, not_on_whatsapp: 0, manual: 0 };
            for (const r of blockedRows) blocklist[r.reason] = (blocklist[r.reason] || 0) + 1;

            const rest = unique.filter((p) => !blocked.has(p));
            const excluded = await audienceGuard.exclusions({ campaignId: body.campaignId || null, phones: rest, policy })
                .catch(() => new Map());
            const rules = { frequency_cap: 0, recent_order: 0, active_chat: 0 };
            for (const reason of excluded.values()) rules[reason] = (rules[reason] || 0) + 1;
            const willSend = rest.length - excluded.size;

            // Days: today's remaining quota, then each day's limit (warm-up grows it)
            const settings = await db.getAllSettings();
            const quota = await db.isDailyLimitReached().catch(() => ({ reached: false }));
            const dailyLimit = settings.enable_daily_limit !== 'false' ? (parseInt(settings.daily_limit || 600, 10) || 600) : null;
            const limitOn = (date) => {
                const w = campaignPolicy.warmupToday(policy, date);
                const caps = [dailyLimit, w && w.limit].filter((n) => Number.isFinite(n));
                return caps.length ? Math.min(...caps) : Infinity;
            };
            let left = willSend; let days = 0; const perDay = [];
            const todayLimit = limitOn(new Date());
            const usedToday = Number(quota.sent) || 0;
            let cap = Number.isFinite(todayLimit) ? Math.max(0, todayLimit - usedToday) : Infinity;
            while (left > 0 && days < 366) {
                const n = Math.min(left, cap);
                if (n > 0) perDay.push(n);
                else perDay.push(0);
                left -= n; days += 1;
                const next = new Date(); next.setDate(next.getDate() + days);
                cap = limitOn(next);
                if (!Number.isFinite(cap)) cap = left;
            }
            const dMin = parseInt(body.delayMin, 10) || parseInt(settings.scheduler_delay_min_ms, 10) || 15000;
            const dMax = parseInt(body.delayMax, 10) || parseInt(settings.scheduler_delay_max_ms, 10) || 25000;
            const avgDelayMs = (Math.max(dMin, 5000) + Math.max(dMax, dMin + 1000)) / 2;

            res.json({
                success: true,
                total: raw.length, invalid, duplicates, unique: unique.length,
                blocklist, rules, willSend,
                quota: { sentToday: usedToday, limitToday: Number.isFinite(todayLimit) ? todayLimit : null, warmup: campaignPolicy.warmupToday(policy) },
                days: willSend > 0 ? days : 0,
                perDay: perDay.slice(0, 14),
                sendingMinutes: Math.round((willSend * avgDelayMs) / 60000),
                frequencyRules: policy.frequency.enabled ? policy.frequency.rules : [],
            });
        } catch (e) { fail(res, e); }
    });

    // ── Report filter → group ──────────────────────────────────────────────────────────────────
    app.post('/api/campaigns/:id/recipients/to-group', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return bad(res, 'Invalid campaign id');
            const { filter, groupId, groupName } = req.body || {};
            if (filter && !recipients.FILTERS[filter]) return bad(res, 'Unknown filter');
            let gid = parseInt(groupId, 10);
            if (!Number.isInteger(gid)) {
                const name = String(groupName || '').trim();
                if (!name || name.length > 150) return bad(res, 'Pick a group or give a new group name');
                gid = (await db.addGroup(name, `From campaign #${id}${filter ? ` (${filter})` : ''}`)).id;
            } else if (await segments.rulesOf(gid)) {
                return bad(res, 'A rule-based group gets its members from its rules; pick a normal group');
            }
            const rows = [];
            for (let offset = 0; offset < 50000; offset += 5000) {
                const page = await recipients.list(id, { filter: filter || null, limit: 5000, offset });
                rows.push(...page);
                if (page.length < 5000) break;
            }
            const contacts = rows.map((r) => ({ name: r.name && r.name !== 'Unknown' ? r.name : '', number: r.phone }));
            await db.bulkAddContactsWithGroup(contacts, gid);
            io.emit('groups_changed');
            res.json({ success: true, groupId: gid, added: contacts.length });
        } catch (e) { fail(res, e); }
    });

    // ── Follow-up sequences ────────────────────────────────────────────────────────────────────
    app.get('/api/followup-sequences', async (req, res) => {
        try { res.json({ success: true, items: await followups.list(), conditions: followups.CONDITIONS, maxSteps: followups.MAX_STEPS }); }
        catch (e) { fail(res, e); }
    });
    app.post('/api/followup-sequences', async (req, res) => {
        try { res.json({ success: true, item: await followups.create(req.body, req.user && req.user.userId) }); }
        catch (e) { fail(res, e); }
    });
    app.put('/api/followup-sequences/:id', async (req, res) => {
        try {
            const item = await followups.update(req.params.id, req.body);
            if (!item) return res.status(404).json({ success: false, error: 'Sequence not found' });
            res.json({ success: true, item });
        } catch (e) { fail(res, e); }
    });
    app.patch('/api/followup-sequences/:id/enabled', async (req, res) => {
        try {
            const item = await followups.setEnabled(req.params.id, !!(req.body && req.body.enabled));
            if (!item) return res.status(404).json({ success: false, error: 'Sequence not found' });
            res.json({ success: true, item });
        } catch (e) { fail(res, e); }
    });
    app.delete('/api/followup-sequences/:id', async (req, res) => {
        try {
            if (!(await followups.remove(req.params.id))) return res.status(404).json({ success: false, error: 'Sequence not found' });
            res.json({ success: true });
        } catch (e) { fail(res, e); }
    });
    app.get('/api/campaigns/:id/followups', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            if (!Number.isInteger(id)) return bad(res, 'Invalid campaign id');
            const [progress, runs] = await Promise.all([
                followups.progress(id),
                many(`SELECT id, name, status, followup_step, total_recipients, sent_count, fail_count, created_at
                        FROM campaigns WHERE parent_campaign_id = $1 ORDER BY id`, [id]),
            ]);
            res.json({ success: true, progress, runs });
        } catch (e) { fail(res, e); }
    });

    // ── Rule-based groups ──────────────────────────────────────────────────────────────────────
    app.post('/api/groups/rules/preview', async (req, res) => {
        try { res.json({ success: true, ...(await segments.preview(req.body && req.body.rules)) }); }
        catch (e) { fail(res, e); }
    });
    app.post('/api/groups/rule-based', async (req, res) => {
        try {
            const { name, description, rules } = req.body || {};
            const n = String(name || '').trim();
            if (!n || n.length > 150) return bad(res, 'Name is required (max 150 characters)');
            segments.validate(rules);
            const g = await db.addGroup(n, description || '');
            const row = await segments.setRules(g.id, rules);
            io.emit('groups_changed');
            res.json({ success: true, group: row });
        } catch (e) { fail(res, e); }
    });
    app.put('/api/groups/:id/rules', async (req, res) => {
        try {
            const row = await segments.setRules(parseInt(req.params.id, 10), req.body ? req.body.rules : null);
            if (!row) return res.status(404).json({ success: false, error: 'Group not found' });
            io.emit('groups_changed');
            res.json({ success: true, group: row });
        } catch (e) { fail(res, e); }
    });
};
