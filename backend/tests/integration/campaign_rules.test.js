/**
 * Campaign rules (2026-12-03): policy in Settings (validated, logged), frequency cap with exemptions and
 * per-campaign override, warm-up daily limit, safety pause, pre-launch estimate, report → group,
 * rule-based groups, follow-up sequences and the follow-up runner.
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const policyMod = require('../../core/messaging/campaign-policy');
const guard = require('../../core/messaging/audience-guard');
const recipients = require('../../core/repositories/campaign-recipients');
const followups = require('../../core/repositories/followups');
const segments = require('../../core/repositories/segments');
const runner = require('../../core/messaging/followup-runner');
const sendGuard = require('../../core/messaging/send-guard');
const CampaignService = require('../../campaign-service');
const schedulerBus = require('../../schedulerBus');
const { authedRequest } = require('../helpers/auth');
const { testQuery } = require('../helpers/test-db');

jest.mock('../../utils/windowHelper', () => ({
    getWindowStatus: jest.fn().mockReturnValue({ isOpen: true, msUntilOpen: 0 }),
}));

const P = (n) => `88017960000${String(n).padStart(2, '0')}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
// warm-up counts business days locally, so its start date is the local date, not the UTC one
const localDate = () => {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
const campaignIds = [];
const groupIds = [];
const newCampaign = async (extra = {}) => {
    const { id } = await db.createScheduledCampaign({
        name: 'rules test', message: 'Hi {{name}}', type: 'instant', target_type: 'contact', target_id: 'bulk',
        scheduled_at: null, total_recipients: 3, ...extra,
    });
    campaignIds.push(id);
    return id;
};
const customer = async (i, extra = {}) => {
    const row = (await q(
        `INSERT INTO customers (number, name, tags, lifecycle_stage, city) VALUES ($1, $2, $3::jsonb, $4, $5)
         ON CONFLICT (number) DO UPDATE SET tags = EXCLUDED.tags, lifecycle_stage = EXCLUDED.lifecycle_stage, city = EXCLUDED.city
         RETURNING id`,
        [P(i), extra.name || `C${i}`, JSON.stringify(extra.tags || []), extra.stage || 'lead', extra.city || 'Dhaka'],
    ))[0];
    return row.id;
};
const savePolicy = (p) => policyMod.savePolicy(p);
const cleanup = async () => {
    await testQuery("DELETE FROM messages WHERE number LIKE '88017960000%'");
    await testQuery("DELETE FROM orders WHERE customer_number LIKE '88017960000%'");
    await testQuery("DELETE FROM customers WHERE number LIKE '88017960000%'");
    await testQuery("DELETE FROM send_blocklist WHERE phone LIKE '88017960000%'");
    if (campaignIds.length) await testQuery('DELETE FROM campaigns WHERE id = ANY($1)', [campaignIds]);
    if (groupIds.length) await testQuery('DELETE FROM groups WHERE id = ANY($1)', [groupIds]);
    await testQuery("DELETE FROM followup_sequences WHERE name LIKE 'rules test%'");
    await testQuery("DELETE FROM app_settings WHERE key = 'campaign_policy'");
    await testQuery("DELETE FROM audit_logs WHERE resource = 'campaign_policy'");
    policyMod.invalidate();
};
beforeAll(cleanup);
afterAll(cleanup);
afterEach(() => {
    jest.restoreAllMocks();
    schedulerBus.removeAllListeners('scheduler_msg_sent');
    schedulerBus.removeAllListeners('scheduler_msg_error');
});

describe('policy', () => {
    test('defaults, clamping, presets, unknown keys dropped', () => {
        const d = policyMod.normalize({});
        expect(d.frequency).toMatchObject({ enabled: true, rules: [{ days: 7, max: 1 }] });
        expect(d.tracking.reply_window_days).toBe(7);
        const p = policyMod.normalize({
            tracking: { reply_window_days: 999, max_tags_per_customer: 1 },
            frequency: { rules: [{ days: 0, max: 0 }, { days: 30, max: 3 }], exempt_tags: ['VIP Customer', ''], exempt_group_ids: ['4', 'x'] },
            warmup: { enabled: true, preset: 'slow', start_limit: 9999 },
            safety: { action: 'explode', max_fail_rate: 500 },
            hacker: { x: 1 },
        });
        expect(p.tracking).toMatchObject({ reply_window_days: 60, max_tags_per_customer: 5 });
        expect(p.frequency.rules).toEqual([{ days: 1, max: 1 }, { days: 30, max: 3 }]);
        expect(p.frequency.exempt_tags).toEqual(['vip_customer']);
        expect(p.frequency.exempt_group_ids).toEqual([4]);
        expect(p.warmup).toMatchObject({ preset: 'slow', start_limit: 50, daily_increase: 25, max_limit: 500 }); // preset wins
        expect(p.safety).toMatchObject({ action: 'pause', max_fail_rate: 100 });
        expect(p.hacker).toBeUndefined();
        const custom = policyMod.normalize({ warmup: { preset: 'custom', start_limit: 70, daily_increase: 10, max_limit: 300 } });
        expect(custom.warmup).toMatchObject({ start_limit: 70, daily_increase: 10, max_limit: 300 });
    });

    test('per-campaign override changes only frequency / safety', () => {
        const base = policyMod.normalize({});
        const m = policyMod.mergeForCampaign(base, { frequency: { enabled: false }, tracking: { reply_window_days: 1 } });
        expect(m.frequency.enabled).toBe(false);
        expect(m.frequency.rules).toEqual(base.frequency.rules);
        expect(m.tracking.reply_window_days).toBe(7);
        expect(policyMod.mergeForCampaign(base, '{"safety":{"enabled":false}}').safety.enabled).toBe(false);
        expect(policyMod.mergeForCampaign(base, null)).toBe(base);
    });

    test('warm-up: day 1 = start limit, grows daily, never above max', () => {
        const p = policyMod.normalize({ warmup: { enabled: true, preset: 'medium', started_on: '2026-12-01' } });
        const day = (d) => policyMod.warmupToday(p, new Date(`2026-12-${String(d).padStart(2, '0')}T15:00:00`));
        expect(day(1)).toEqual({ day: 1, limit: 100 });
        expect(day(3)).toEqual({ day: 3, limit: 200 });
        expect(policyMod.warmupToday(p, new Date('2027-03-01T10:00:00')).limit).toBe(1000);
        expect(policyMod.warmupToday(policyMod.normalize({}))).toBeNull();
    });

    test('API: manager saves (validated, logged with before/after); operator may read but not save', async () => {
        const manager = await authedRequest(app, 'manager');
        const res = await manager.put('/api/campaign-policy').send({ policy: { frequency: { rules: [{ days: 3, max: 1 }] }, warmup: { enabled: true, preset: 'fast' } } }).expect(200);
        expect(res.body.policy.frequency.rules).toEqual([{ days: 3, max: 1 }]);
        expect(res.body.policy.warmup.started_on).toBe(localDate());
        expect(res.body.warmupToday).toEqual({ day: 1, limit: 200 });
        const got = await manager.get('/api/campaign-policy').expect(200);
        expect(got.body.history[0].details.changed).toEqual(expect.arrayContaining(['frequency', 'warmup']));
        expect(got.body.history[0].details.before.frequency.rules).toEqual([{ days: 7, max: 1 }]);
        expect(got.body.history[0].user_name).toBeTruthy();

        const operator = await authedRequest(app, 'operator');
        await operator.get('/api/campaign-policy').expect(200);
        await operator.put('/api/campaign-policy').send({ policy: {} }).expect(403);

        // daily quota now uses the warm-up limit (lower than the default 600)
        const quota = await db.isDailyLimitReached();
        expect(quota.limit).toBe(200);
        expect(quota.warmup).toEqual({ day: 1, limit: 200 });
        await savePolicy({});
        expect((await db.isDailyLimitReached()).warmup).toBeNull();
    });

    test('tracking values from the policy: tag limit and reply window', async () => {
        await customer(1, { tags: [] });
        await savePolicy({ tracking: { max_tags_per_customer: 5 } });
        await db.addCustomerTags(P(1), ['a', 'b', 'c', 'd', 'e', 'f', 'g']);
        expect((await q('SELECT tags FROM customers WHERE number = $1', [P(1)]))[0].tags).toEqual(['c', 'd', 'e', 'f', 'g']);

        const cid = await newCampaign();
        await recipients.recordOutcome({ campaignId: cid, phone: P(1), status: 'sent' });
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '3 days' WHERE campaign_id = $1", [cid]);
        await savePolicy({ tracking: { reply_window_days: 2 } });
        expect(await db.recordCampaignReply(P(1), 'late')).toBeNull();
        await savePolicy({ tracking: { reply_window_days: 5 } });
        expect(await db.recordCampaignReply(P(1), 'in time')).toMatchObject({ campaign_id: cid, first: true });
        await savePolicy({});
    });
});

describe('frequency cap and exemptions', () => {
    test('left out: got a campaign within the window, ordered recently, chatting now; exempt group/tag kept', async () => {
        const earlier = await newCampaign();
        for (const i of [10, 11, 12, 13]) await recipients.recordOutcome({ campaignId: earlier, phone: P(i), status: 'delivered' });
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '10 days' WHERE campaign_id = $1 AND phone = $2", [earlier, P(13)]);
        const vipId = await customer(11, { tags: ['vip'] });
        const gId = (await db.addGroup('rules test exempt')).id; groupIds.push(gId);
        const memberId = await customer(12);
        await db.addContactToGroup(memberId, gId);
        await testQuery("INSERT INTO orders (customer_number, status, created_at) VALUES ($1, 'pending', now() - interval '2 days')", [P(14)]);
        await testQuery("INSERT INTO messages (number, text, type, timestamp) VALUES ($1, 'hello?', 'received', now() - interval '1 hour')", [P(15)]);
        void vipId;

        const policy = policyMod.normalize({
            frequency: { rules: [{ days: 7, max: 1 }], skip_recent_order_days: 7, skip_active_chat_hours: 24, exempt_tags: ['vip'], exempt_group_ids: [gId] },
        });
        const current = await newCampaign();
        const out = await guard.exclusions({ campaignId: current, phones: [P(10), P(11), P(12), P(13), P(14), P(15), P(16)], policy });
        expect(Object.fromEntries(out)).toEqual({ [P(10)]: 'frequency_cap', [P(14)]: 'recent_order', [P(15)]: 'active_chat' });

        // the earlier campaign itself (a resend / its follow-ups) never counts against its own recipients
        expect((await guard.exclusions({ campaignId: earlier, phones: [P(10)], policy })).size).toBe(0);
        // a follow-up run of `earlier` counts as `earlier`, not as a second campaign
        const fu = await newCampaign();
        await db.setCampaignExtras(fu, { parentCampaignId: earlier, followupStep: 1 });
        await recipients.recordOutcome({ campaignId: fu, phone: P(10), status: 'sent' });
        const twoIn30 = policyMod.normalize({ frequency: { rules: [{ days: 30, max: 2 }] } });
        expect((await guard.exclusions({ campaignId: current, phones: [P(10)], policy: twoIn30 })).size).toBe(0);
        // off: nobody left out
        expect((await guard.exclusions({ campaignId: current, phones: [P(10)], policy: policyMod.normalize({ frequency: { enabled: false } }) })).size).toBe(0);
    });

    test('engine skips capped numbers (tracked as skipped), a campaign override turns the cap off', async () => {
        const earlier = await newCampaign();
        await recipients.recordOutcome({ campaignId: earlier, phone: P(20), status: 'read' });
        sendGuard.setWhatsAppStateProvider(null);
        const run = async (pid, policy) => {
            const io = { to: jest.fn().mockReturnThis(), emit: jest.fn((e, d) => { if (e === 'service_send_message' && d.reqId) setImmediate(() => schedulerBus.emit('scheduler_msg_sent', { reqId: d.reqId })); }) };
            const mdb = {
                ...db,
                getAllSettings: jest.fn().mockResolvedValue({ enable_batching: 'false', enable_jitter: 'false', enable_windows: 'false' }),
                isDailyLimitReached: jest.fn().mockResolvedValue({ reached: false, sent: 0, limit: 1000 }),
                saveActiveExecution: jest.fn().mockResolvedValue({}),
                removeActiveExecution: jest.fn().mockResolvedValue({}),
                updateActiveExecutionProgress: jest.fn().mockResolvedValue({}),
                markActiveExecutionInFlight: jest.fn().mockResolvedValue({}),
                bulkInsertCancelledMessages: jest.fn().mockResolvedValue({}),
            };
            await new CampaignService(io, mdb, new Map(), new Map()).runInstantCampaign(pid, {
                name: 'rules test run', targets: [{ phone: P(20), name: 'A' }, { phone: P(21), name: 'B' }], text: 'hi', delayMin: 1, delayMax: 2, policy,
            });
            const created = (await q("SELECT id FROM campaigns WHERE name = 'rules test run' ORDER BY id DESC LIMIT 1"))[0].id;
            campaignIds.push(created);
            return { sent: io.emit.mock.calls.filter(([e]) => e === 'service_send_message').map(([, d]) => d.to), created };
        };
        const first = await run('rules-cap-1');
        expect(first.sent).toEqual([P(21)]);
        await new Promise((r) => setTimeout(r, 50));
        const skippedRow = (await q('SELECT status, skip_reason FROM campaign_recipients WHERE campaign_id = $1 AND phone = $2', [first.created, P(20)]))[0];
        expect(skippedRow).toEqual({ status: 'skipped', skip_reason: 'frequency_cap' });

        const second = await run('rules-cap-2', { frequency: { enabled: false } });
        expect(second.sent).toEqual([P(20), P(21)]);
        expect((await q('SELECT policy FROM campaigns WHERE id = $1', [second.created]))[0].policy).toEqual({ frequency: { enabled: false } });
    }, 60000);
});

describe('safety', () => {
    test('health: passes a limit only after min_sample sends; window restarts with `since`', async () => {
        const cid = await newCampaign();
        const policy = policyMod.normalize({ safety: { min_sample: 10, max_fail_rate: 20, max_not_on_whatsapp_rate: 30, max_opt_out_rate: 5 } });
        const since = new Date(Date.now() - 1000);
        for (let i = 30; i < 37; i++) await recipients.recordOutcome({ campaignId: cid, phone: P(i), status: 'sent' });
        for (let i = 37; i < 40; i++) await recipients.recordOutcome({ campaignId: cid, phone: P(i), status: 'failed' });
        expect(await guard.health({ campaignId: cid, policy, since })).toMatchObject({ rule: 'fail_rate', rate: 30, limit: 20, attempts: 10 });
        expect(await guard.health({ campaignId: cid, policy, since: new Date(Date.now() + 1000) })).toBeNull();
        expect(await guard.health({ campaignId: cid, policy: policyMod.normalize({ safety: { enabled: false } }), since })).toBeNull();
        const big = policyMod.normalize({ safety: { min_sample: 50 } });
        expect(await guard.health({ campaignId: cid, policy: big, since })).toBeNull();
    });

    test('safetyCheck: every check_every sends; pause_and_lower_limit lowers the daily limit (logged)', async () => {
        await testQuery("INSERT INTO app_settings (key, value) VALUES ('daily_limit', '400') ON CONFLICT (key) DO UPDATE SET value = '400'");
        const policy = policyMod.normalize({ safety: { check_every: 2, action: 'pause_and_lower_limit', lower_limit_percent: 50 } });
        const fakeDb = { ...db, campaignHealth: jest.fn().mockResolvedValue({ rule: 'fail_rate', message: 'Safety pause: test.' }) };
        const state = { since: new Date(0), count: 0 };
        expect(await sendGuard.safetyCheck(fakeDb, { campaignId: 1, policy, state })).toBeNull();
        const hit = await sendGuard.safetyCheck(fakeDb, { campaignId: 1, policy, state });
        expect(hit.message).toBe('Safety pause: test. Daily limit lowered to 200.');
        expect(state.since.getTime()).toBeGreaterThan(0);
        expect((await q("SELECT value FROM app_settings WHERE key = 'daily_limit'"))[0].value).toBe('200');
        await testQuery("UPDATE app_settings SET value = '600' WHERE key = 'daily_limit'");
    });
});

describe('estimate', () => {
    test('counts invalid, duplicates, blocklist, rule skips; days follow the daily limit', async () => {
        await testQuery("INSERT INTO app_settings (key, value) VALUES ('daily_limit', '100') ON CONFLICT (key) DO UPDATE SET value = '100'");
        await db.addToSendBlocklist(P(40), 'opt_out', 'STOP');
        const earlier = await newCampaign();
        await recipients.recordOutcome({ campaignId: earlier, phone: P(41), status: 'sent' });
        const phones = [P(40), P(41), P(42), P(42), 'abc', ...Array.from({ length: 250 }, (_, i) => `8801795${String(i).padStart(6, '0')}`)];
        const api = await authedRequest(app, 'manager');
        const res = await api.post('/api/campaigns/estimate').send({ phones, delayMin: 20000, delayMax: 40000 }).expect(200);
        expect(res.body).toMatchObject({
            total: 255, invalid: 1, duplicates: 1, unique: 253,
            blocklist: { opt_out: 1 }, rules: { frequency_cap: 1 }, willSend: 251,
        });
        expect(res.body.days).toBeGreaterThanOrEqual(3); // 100 a day
        expect(res.body.perDay[1]).toBe(100);
        expect(res.body.perDay.reduce((a, b) => a + b, 0)).toBe(251);
        expect(Math.max(...res.body.perDay)).toBeLessThanOrEqual(100);
        expect(res.body.sendingMinutes).toBe(Math.round((251 * 30000) / 60000));
        const off = await api.post('/api/campaigns/estimate').send({ phones: [P(41)], policy: { frequency: { enabled: false } } }).expect(200);
        expect(off.body.willSend).toBe(1);
        await testQuery("UPDATE app_settings SET value = '600' WHERE key = 'daily_limit'");
    });
});

describe('report → group', () => {
    test('a report filter goes into a new or existing group; rule-based groups are refused', async () => {
        const cid = await newCampaign();
        await recipients.recordOutcome({ campaignId: cid, phone: P(50), name: 'Seen One', status: 'sent', whatsappId: 'rt-50' });
        await recipients.markAck('rt-50', 'read');
        await recipients.recordOutcome({ campaignId: cid, phone: P(51), status: 'delivered' });
        const api = await authedRequest(app, 'manager');
        const res = await api.post(`/api/campaigns/${cid}/recipients/to-group`).send({ filter: 'read_no_reply', groupName: 'rules test seen' }).expect(200);
        groupIds.push(res.body.groupId);
        expect(res.body.added).toBe(1);
        expect((await db.getContactsByGroup(res.body.groupId)).map((c) => c.number)).toEqual([P(50)]);
        await api.post(`/api/campaigns/${cid}/recipients/to-group`).send({ filter: 'nope', groupName: 'x' }).expect(400);
        await api.post(`/api/campaigns/${cid}/recipients/to-group`).send({}).expect(400);
    });
});

describe('rule-based groups', () => {
    test('validate rejects unknown fields/operators and bad values', () => {
        expect(() => segments.validate({ conditions: [] })).toThrow(/at least one/);
        expect(() => segments.validate({ conditions: [{ field: 'sql', op: 'is', value: 'x' }] })).toThrow(/unknown field/);
        expect(() => segments.validate({ conditions: [{ field: 'tag', op: 'drop', value: 'x' }] })).toThrow(/unknown operator/);
        expect(() => segments.validate({ conditions: [{ field: 'order', op: 'within_days', value: -1 }] })).toThrow(/number/);
        expect(segments.validate({ match: 'any', conditions: [{ field: 'tag', op: 'has', value: 'Price Asked' }] }).conditions[0].value).toBe('price_asked');
    });

    test('members follow the rules and stay current (interested, no order in 14 days)', async () => {
        await customer(60, { tags: ['interested'] });
        await customer(61, { tags: ['interested'] });
        await customer(62, { tags: ['other'] });
        await testQuery("INSERT INTO orders (customer_number, status, created_at) VALUES ($1, 'pending', now() - interval '1 day')", [P(61)]);
        const rules = { match: 'all', conditions: [{ field: 'tag', op: 'has', value: 'interested' }, { field: 'order', op: 'not_within_days', value: 14 }, { field: 'city', op: 'is', value: 'dhaka' }] };
        const api = await authedRequest(app, 'manager');
        const pv = await api.post('/api/groups/rules/preview').send({ rules }).expect(200);
        expect(pv.body.sample.map((s) => s.number)).toContain(P(60));
        expect(pv.body.sample.map((s) => s.number)).not.toContain(P(61));
        const created = await api.post('/api/groups/rule-based').send({ name: 'rules test interested', rules }).expect(200);
        groupIds.push(created.body.group.id);
        const members = (await db.getContactsByGroup(created.body.group.id)).map((c) => c.number);
        expect(members).toContain(P(60));
        expect(members).not.toContain(P(61));
        expect(members).not.toContain(P(62));

        await testQuery("INSERT INTO orders (customer_number, status, created_at) VALUES ($1, 'pending', now())", [P(60)]);
        expect((await db.getContactsByGroup(created.body.group.id)).map((c) => c.number)).not.toContain(P(60));

        const list = await api.get('/api/groups').expect(200);
        const g = list.body.find((x) => x.id === created.body.group.id);
        expect(g.rules.conditions).toHaveLength(3);
        await api.post('/api/groups/rules/preview').send({ rules: { conditions: [{ field: 'x' }] } }).expect(400);
        await api.post('/api/groups/rule-based').send({ name: '', rules }).expect(400);
        // members of a rule-based group come from its rules: adding people by hand is refused
        const c62 = (await testQuery('SELECT id FROM customers WHERE number = $1', [P(62)])).rows[0].id;
        await api.post(`/api/groups/${created.body.group.id}/contacts/bulk-add`).send({ contactIds: [c62] }).expect(400);
        await api.post(`/api/groups/${created.body.group.id}/contacts/sync`).send({ contactIds: [c62] }).expect(400);
        await api.post('/api/contacts/bulk').send({ contacts: [{ name: 'x', number: P(62) }], groupId: created.body.group.id }).expect(400);
    });

    test('campaign conditions: replied / seen-no-reply to a campaign', async () => {
        const cid = await newCampaign();
        await customer(63); await customer(64);
        await recipients.recordOutcome({ campaignId: cid, phone: P(63), status: 'sent' });
        await recipients.recordOutcome({ campaignId: cid, phone: P(64), status: 'sent', whatsappId: 'rg-64' });
        await recipients.markAck('rg-64', 'read');
        await recipients.recordReply(P(63), 'yes');
        const phones = async (op) => (await segments.members({ conditions: [{ field: 'campaign', op, campaign_id: cid }] })).map((c) => c.number);
        expect(await phones('replied')).toEqual([P(63)]);
        expect(await phones('read_no_reply')).toEqual([P(64)]);
    });
});

describe('follow-up sequences', () => {
    test('validation and API (create, list, update, toggle, delete; operator may not)', async () => {
        expect(() => followups.validate({ name: 'x', steps: [] })).toThrow(/at least one step/);
        expect(() => followups.validate({ name: 'x', steps: [{ condition: 'who', wait_hours: 5, message: 'm' }] })).toThrow(/who gets it/);
        expect(() => followups.validate({ name: 'x', steps: [{ condition: 'no_reply', wait_hours: 0, message: 'm' }] })).toThrow(/wait/);
        expect(() => followups.validate({ name: 'x', steps: [{ condition: 'no_reply', wait_hours: 5 }] })).toThrow(/message or pick a template/);

        const api = await authedRequest(app, 'manager');
        const body = { name: 'rules test seq', steps: [{ condition: 'read_no_reply', wait_hours: 48, message: 'Still interested, {{name}}?' }], stop_on: { reply: true, order: true, tags: ['Not Interested'] } };
        const created = await api.post('/api/followup-sequences').send(body).expect(200);
        expect(created.body.item.stop_on.tags).toEqual(['not_interested']);
        const id = created.body.item.id;
        expect((await api.get('/api/followup-sequences').expect(200)).body.items.some((s) => s.id === id)).toBe(true);
        await api.put(`/api/followup-sequences/${id}`).send({ ...body, name: 'rules test seq 2' }).expect(200);
        expect((await api.patch(`/api/followup-sequences/${id}/enabled`).send({ enabled: false }).expect(200)).body.item.enabled).toBe(false);
        await api.post('/api/followup-sequences').send({ name: '' }).expect(400);
        const operator = await authedRequest(app, 'operator');
        await operator.post('/api/followup-sequences').send(body).expect(403);
        await api.delete(`/api/followup-sequences/${id}`).expect(200);
        await api.delete(`/api/followup-sequences/${id}`).expect(404);
    });

    test('runner: stops repliers / buyers / STOP, sends the due step once as its own campaign', async () => {
        const seq = await followups.create({
            name: 'rules test runner',
            steps: [{ condition: 'no_reply', wait_hours: 24, message: 'Reminder {{name}}' }, { condition: 'read_no_reply', wait_hours: 48, message: 'Last call' }],
            stop_on: { reply: true, order: true },
        });
        const cid = await newCampaign({ name: 'rules test base', delayMin: 30, delayMax: 40 });
        await db.setCampaignExtras(cid, { followupSequenceId: seq.id });
        await testQuery("UPDATE campaigns SET status = 'completed' WHERE id = $1", [cid]);
        for (const i of [70, 71, 72, 73, 74]) await recipients.recordOutcome({ campaignId: cid, phone: P(i), name: `N${i}`, status: 'delivered' });
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '30 hours' WHERE campaign_id = $1", [cid]);
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '2 hours' WHERE campaign_id = $1 AND phone = $2", [cid, P(74)]); // not due yet
        await testQuery("INSERT INTO messages (number, text, type, timestamp) VALUES ($1, 'yes please', 'received', now() - interval '1 hour')", [P(70)]);
        await testQuery("INSERT INTO orders (customer_number, status, created_at) VALUES ($1, 'pending', now())", [P(71)]);
        await db.addToSendBlocklist(P(72), 'opt_out', 'STOP');

        sendGuard.setWhatsAppStateProvider(() => 'ready');
        const started = [];
        const fakeService = { runInstantCampaign: jest.fn((pid, data) => { started.push(data); return Promise.resolve(); }) };
        const deps = { db: { ...db, getActiveExecutions: jest.fn().mockResolvedValue([]) }, campaignService: fakeService };
        try {
            const r1 = await runner.runOnce({ ...deps, force: true });
            expect(r1.started).toMatchObject({ campaignId: cid, step: 1, recipients: 1 });
            expect(started[0]).toMatchObject({
                name: 'rules test base · Follow-up 1', text: 'Reminder {{name}}', parentCampaignId: cid, followupStep: 1,
                delayMin: 30, delayMax: 40, policy: { frequency: { enabled: false } },
            });
            expect(started[0].targets).toEqual([{ name: 'N73', phone: P(73) }]);
            const rows = Object.fromEntries((await q('SELECT phone, followup_step, followup_stopped FROM campaign_recipients WHERE campaign_id = $1', [cid])).map((r) => [r.phone, [r.followup_step, r.followup_stopped]]));
            expect(rows).toEqual({
                [P(70)]: [0, 'replied'], [P(71)]: [0, 'ordered'], [P(72)]: [0, 'opted_out'], [P(73)]: [1, null], [P(74)]: [0, null],
            });
            // nothing new due: no second run, nobody gets step 1 twice
            expect((await runner.runOnce({ ...deps, force: true })).skipped).toBe('nothing_due');
            // a campaign is sending: wait
            const busyDeps = { ...deps, db: { ...db, getActiveExecutions: jest.fn().mockResolvedValue([{ status: 'running' }]) } };
            expect((await runner.runOnce({ ...busyDeps, force: true })).skipped).toBe('campaign_running');
            // disabled sequence: nothing
            await followups.setEnabled(seq.id, false);
            await testQuery("UPDATE campaign_recipients SET followup_last_at = now() - interval '3 days' WHERE campaign_id = $1", [cid]);
            expect((await runner.runOnce({ ...deps, force: true })).skipped).toBe('nothing_due');
            const progress = await followups.progress(cid);
            expect(progress).toEqual(expect.arrayContaining([{ step: 1, stopped: null, n: 1 }, { step: 0, stopped: 'replied', n: 1 }]));
        } finally {
            sendGuard.setWhatsAppStateProvider(null);
            runner.stop();
        }
    });
});
