/**
 * The campaign add-ons (2026-12-04):
 *  - CSV export: one download for the whole report (or the current filter), proper quoting
 *  - revenue attribution: orders placed by recipients in the days after the message
 *  - hot leads: who ordered / replied / is most engaged after the campaign
 *  - A/B: two campaigns, one audience, stable 50/50 split; compared via GET /:id/ab
 *  - best send-time: the hour most people open messages
 *  - test send: one real message to one number, refused when WhatsApp is offline
 */
'use strict';

const app = require('../../server');
const db = require('../../db');
const recipients = require('../../core/repositories/campaign-recipients');
const CampaignService = require('../../campaign-service');
const sendGuard = require('../../core/messaging/send-guard');
const { authedRequest } = require('../helpers/auth');
const { testQuery, truncateTables } = require('../helpers/test-db');

jest.mock('../../utils/windowHelper', () => ({
    getWindowStatus: jest.fn().mockReturnValue({ isOpen: true, msUntilOpen: 0 }),
}));

const P = (n) => `88017990000${String(n).padStart(2, '0')}`;
const q = async (sql, params) => (await testQuery(sql, params)).rows;
const campaignIds = [];
const newCampaign = async (extra = {}) => {
    const { id } = await db.createScheduledCampaign({
        name: 'add test', message: 'Hello {{name}}', type: 'scheduled', target_type: 'group', target_id: 1,
        scheduled_at: new Date().toISOString(), total_recipients: 5, ...extra,
    });
    campaignIds.push(id);
    return id;
};
const cleanup = async () => {
    // ledger entries pin the orders (ON DELETE RESTRICT); the plain INSERT fired their trigger,
    // and the ledger is append-only (its trigger blocks DELETE), so TRUNCATE is the only wipe
    await truncateTables(['customer_ledger_entries']);
    await testQuery("DELETE FROM orders WHERE customer_number LIKE '88017990000%'");
    await testQuery("DELETE FROM customers WHERE number LIKE '88017990000%'");
    await testQuery("DELETE FROM campaign_recipients WHERE phone LIKE '88017990000%'");
    await testQuery("DELETE FROM app_settings WHERE key = 'timezone_offset'");
    if (campaignIds.length) await testQuery('DELETE FROM campaigns WHERE id = ANY($1)', [campaignIds]);
};
beforeAll(cleanup);
afterAll(cleanup);
afterEach(() => jest.restoreAllMocks());

// The same stable hash the route uses: even -> A, odd -> B.
const expectedSplit = (phones) => {
    const hash = (p) => { let h = 0; for (let i = 0; i < p.length; i++) h = (h * 31 + p.charCodeAt(i)) >>> 0; return h; };
    const a = []; const b = [];
    for (const p of phones) (hash(p) % 2 === 0 ? a : b).push(p);
    return { a, b };
};

describe('CSV export', () => {
    test('downloads the whole report (or one filter) as a quoted CSV attachment', async () => {
        const cid = await newCampaign({ total_recipients: 3, name: 'csv "campaign"' });
        await recipients.recordOutcome({ campaignId: cid, phone: P(80), name: 'Has, Comma', status: 'failed', error: 'boom, "twice"' });
        await recipients.recordOutcome({ campaignId: cid, phone: P(81), name: 'Rina', status: 'sent', whatsappId: 'wa-81' });
        await recipients.markAck('wa-81', 'read');

        const api = await authedRequest(app, 'superadmin');
        const all = await api.get(`/api/campaigns/${cid}/recipients.csv`).expect(200);
        expect(all.headers['content-type']).toMatch(/text\/csv/);
        expect(all.headers['content-disposition']).toMatch(/_recipients\.csv/);
        const lines = all.text.trim().split('\r\n');
        expect(lines[0]).toBe('name,phone,status,skip_reason,error,sent_at,delivered_at,read_at,replied_at,reply_count,first_reply,opted_out_at,tags');
        // a comma or a quote in the name / error forces the cell to be wrapped and doubled
        const failed = lines.find((l) => l.includes(P(80))) || lines[1];
        expect(failed).toContain('"Has, Comma"');
        expect(failed).toContain('""twice""');

        const read = await api.get(`/api/campaigns/${cid}/recipients.csv?filter=read`).expect(200);
        const readLines = read.text.trim().split('\r\n');
        expect(readLines).toHaveLength(2); // header + Rina only
        expect(readLines[1]).toContain(`,${P(81)},read,`);

        await api.get('/api/campaigns/99999999/recipients.csv').expect(404);
    });
});

describe('revenue attribution', () => {
    test('orders inside the window count; outside or cancelled do not', async () => {
        const cid = await newCampaign({ total_recipients: 4 });
        const add = (i, status, extra = {}) => recipients.recordOutcome({ campaignId: cid, phone: P(i), status, ...extra });
        await add(70, 'read', { whatsappId: 'wa-70' });
        await add(71, 'delivered', { whatsappId: 'wa-71' });
        await add(72, 'sent');
        await add(73, 'skipped', { skipReason: 'opt_out' });
        // sent 10 days ago: the default 7-day window is [now-10d, now-3d], a 2-day window is [now-10d, now-8d]
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '10 days' WHERE campaign_id = $1 AND status <> 'skipped'", [cid]);
        await testQuery("DELETE FROM app_settings WHERE key = 'timezone_offset'");

        const order = (num, paid, ageDays, status = 'completed') => testQuery(
            "INSERT INTO orders (customer_number, status, total_amount, amount_paid, created_at) VALUES ($1, $2, $3, $4, now() - ($5 || ' days')::interval)",
            [P(num), status, String(paid), String(paid), String(ageDays)],
        );
        await order(70, 100, 9);            // 9 days ago: inside the 7-day window
        await order(70, 200, 4);            // 4 days ago: inside the 7-day window
        await order(71, 500, 5);            // 5 days ago: inside, delivered recipient
        await order(72, 900, 12);          // 12 days ago: before the send -> out of every window
        await order(70, 1000, 4, 'cancelled'); // cancelled: always excluded
        await testQuery('INSERT INTO customers (number, name) VALUES ($1, $2)', [P(70), 'Payel']);

        const api = await authedRequest(app, 'superadmin');
        const res = await api.get(`/api/campaigns/${cid}/revenue`).expect(200);
        // default 7-day window: P70 = 100+200 = 300 (2 orders), P71 = 500 (1 order) -> 800 across 3 orders
        expect(res.body).toMatchObject({ success: true, revenueTotal: '800.00', ordersCount: 3, windowDays: 7 });
        expect(res.body.byRecipient.find((r) => r.phone === P(70))).toMatchObject({ name: 'Payel', ordersCount: 2, amount: 300 });

        const narrow = await api.get(`/api/campaigns/${cid}/revenue?window_days=2`).expect(200);
        // a 2-day window keeps only the 9-days-ago order (the 4- and 5-days-ago ones fall outside [now-10d, now-8d])
        expect(narrow.body).toMatchObject({ revenueTotal: '100.00', ordersCount: 1, windowDays: 2 });

        // nothing at all: zero, not an error
        const empty = await newCampaign({ total_recipients: 1 });
        await recipients.recordOutcome({ campaignId: empty, phone: P(74), status: 'sent' });
        const resEmpty = await api.get(`/api/campaigns/${empty}/revenue`).expect(200);
        expect(resEmpty.body).toMatchObject({ success: true, revenueTotal: '0.00', ordersCount: 0 });
    });
});

describe('hot leads', () => {
    test('an order beats a reply beats engagement; a skipped number is never a lead', async () => {
        const cid = await newCampaign({ total_recipients: 4 });
        const add = (i, status, extra = {}) => recipients.recordOutcome({ campaignId: cid, phone: P(i), status, ...extra });
        await add(60, 'read', { whatsappId: 'wa-60' });        // ordered after the message
        await add(61, 'read', { whatsappId: 'wa-61' });        // replied, no order
        await add(62, 'delivered', { whatsappId: 'wa-62' });   // no reply, engagement 5
        await add(63, 'skipped', { skipReason: 'manual' });    // never sent
        await testQuery("UPDATE campaign_recipients SET sent_at = now() - interval '1 hour' WHERE campaign_id = $1", [cid]);
        await recipients.recordReply(P(61), 'price?');
        await testQuery('INSERT INTO customers (number, name, engagement_score) VALUES ($1, $2, $3)', [P(61), 'Rina', 9]);
        await testQuery('INSERT INTO customers (number, name, engagement_score) VALUES ($1, $2, $3)', [P(62), 'Karim', 5]);
        await testQuery('INSERT INTO orders (customer_number, status, total_amount, amount_paid, created_at) VALUES ($1, $2, $3, $4, now())',
            [P(60), 'completed', '800', '800']);

        const api = await authedRequest(app, 'superadmin');
        const res = await api.get(`/api/campaigns/${cid}/hot-leads`).expect(200);
        expect(res.body.leads.map((l) => l.phone)).toEqual([P(60), P(61), P(62)]); // 63 skipped
        expect(res.body.leads[0]).toMatchObject({ hot: 'ordered', orderAmount: 800 });
        expect(res.body.leads[1]).toMatchObject({ hot: 'replied' });
        expect(res.body.leads[2]).toMatchObject({ hot: 'engaged' });

        // no order, no reply, and never actually sent (skipped) -> no lead at all
        const none = await newCampaign({ total_recipients: 1 });
        await recipients.recordOutcome({ campaignId: none, phone: P(64), status: 'skipped', skipReason: 'manual' });
        expect((await api.get(`/api/campaigns/${none}/hot-leads`).expect(200)).body.leads).toEqual([]);
    });
});

describe('A/B split', () => {
    test('the same audience is split 50/50 by a stable phone hash, into two sibling campaigns', async () => {
        const api = await authedRequest(app, 'superadmin');
        const targets = Array.from({ length: 200 }, (_, i) => ({ phone: P(i + 1), name: `C${i}` }));
        const run = jest.spyOn(CampaignService.prototype, 'runInstantCampaign').mockResolvedValue(undefined);

        const res = await api.post('/api/campaigns/ab')
            .send({ name: 'AB test', targets, variants: ['version A', 'version B'] })
            .expect(200);
        const { aCount, bCount, campaignA, campaignB, abGroupId } = res.body;
        const exp = expectedSplit(targets.map((t) => t.phone));
        expect(aCount).toBe(exp.a.length);
        expect(bCount).toBe(exp.b.length);
        expect(aCount + bCount).toBe(200);

        const [a, b] = await q(
            'SELECT name, variant_label, ab_group_id, total_recipients FROM campaigns WHERE id IN ($1, $2) ORDER BY variant_label',
            [campaignA, campaignB],
        );
        expect(a).toMatchObject({ variant_label: 'A', ab_group_id: abGroupId, total_recipients: aCount });
        expect(b).toMatchObject({ variant_label: 'B', ab_group_id: abGroupId, total_recipients: bCount });

        const calls = run.mock.calls.map(([, data]) => data);
        expect(calls).toHaveLength(2);
        const callA = calls.find((c) => c.variantLabel === 'A');
        const callB = calls.find((c) => c.variantLabel === 'B');
        expect(callA.targets.map((t) => t.phone)).toEqual(exp.a);
        expect(callB.targets.map((t) => t.phone)).toEqual(exp.b);
        expect(callA).toMatchObject({ text: 'version A', resyncCampaignId: campaignA, abGroupId });
        expect(callB).toMatchObject({ text: 'version B', resyncCampaignId: campaignB, abGroupId });
        campaignIds.push(campaignA, campaignB);

        // compare: no recipients tracked yet -> winner is null, both siblings listed
        const ab = await api.get(`/api/campaigns/${campaignA}/ab`).expect(200);
        expect(ab.body).toMatchObject({ success: true, abGroupId, winner: null });
        expect(ab.body.variants.map((v) => v.label)).toEqual(['A', 'B']);

        // a plain campaign has no siblings
        const plain = await newCampaign();
        expect((await api.get(`/api/campaigns/${plain}/ab`).expect(200)).body).toMatchObject({ abGroupId: null, variants: [] });
    });

    test('two non-empty variants are required', async () => {
        const api = await authedRequest(app, 'superadmin');
        await api.post('/api/campaigns/ab').send({ targets: [], variants: ['a', 'b'] }).expect(400);
        await api.post('/api/campaigns/ab').send({ targets: [{ phone: P(1) }], variants: ['a'] }).expect(400);
        await api.post('/api/campaigns/ab').send({ targets: [{ phone: P(1) }], variants: ['a', '  '] }).expect(400);
    });
});

describe('best send-time', () => {
    test('ranks hours of day (in the settings timezone) when messages were opened', async () => {
        // isolate: only this test's rows matter to the global aggregation
        await testQuery('DELETE FROM campaign_recipients');
        // timestamptz + time is interpreted in the session tz (here Asia/Dhaka), so set the
        // settings offset to the session's own offset (minutes, like the rest of the app: 360 = +6)
        // and the route's AT TIME ZONE cancels out
        const sessionOffset = String(Math.round((await q('SELECT extract(timezone from now()) AS t'))[0].t / 60));
        await testQuery('INSERT INTO app_settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = $2', ['timezone_offset', sessionOffset]);

        const cid = await newCampaign({ total_recipients: 6 });
        // read_at set to yesterday at a fixed hour (0 offset), so the UTC hour is deterministic
        const atHour = (i, hour) =>
            recipients.recordOutcome({ campaignId: cid, phone: P(i), status: 'delivered', whatsappId: `wa-${i}` })
                .then(() => testQuery(
                    "UPDATE campaign_recipients SET read_at = (date_trunc('day', now() - interval '1 day') + ($2 || ':00')::time) WHERE campaign_id = $1 AND phone = $3",
                    [cid, String(hour).padStart(2, '0'), P(i)],
                ));
        await atHour(40, 14);
        await atHour(41, 14);
        await atHour(42, 14);
        await atHour(43, 13);
        await atHour(44, 13);
        await atHour(45, 12);

        const api = await authedRequest(app, 'superadmin');
        const res = await api.get('/api/campaigns/best-send-time').expect(200);
        expect(res.body.bestHour).toBe(14);
        expect(res.body.top.slice(0, 3)).toEqual([
            { hour: 14, count: 3 },
            { hour: 13, count: 2 },
            { hour: 12, count: 1 },
        ]);
        expect(res.body.sampleSize).toBe(6);

        // nothing inside the 30-day window: the sensible default, not an error
        await testQuery("UPDATE campaign_recipients SET read_at = read_at - interval '50 days' WHERE campaign_id = $1", [cid]);
        const old = await api.get('/api/campaigns/best-send-time?days=30').expect(200);
        expect(old.body).toMatchObject({ bestHour: 11, sampleSize: 0 });
    });
});

describe('test send', () => {
    test('refuses a bad number, empty content, and an offline WhatsApp', async () => {
        const api = await authedRequest(app, 'superadmin');
        await api.post('/api/campaigns/test-send').send({ phone: '12', text: 'hi' }).expect(400);
        await api.post('/api/campaigns/test-send').send({ phone: P(50) }).expect(400);
        sendGuard.setWhatsAppStateProvider(() => 'disconnected');
        try {
            await api.post('/api/campaigns/test-send').send({ phone: P(50), text: 'hi' }).expect(503);
        } finally {
            sendGuard.setWhatsAppStateProvider(null);
        }
    });

    test('when WhatsApp is ready, one real message goes out and no campaign is tracked', async () => {
        const run = jest.spyOn(CampaignService.prototype, 'sendWithAck').mockResolvedValue({ success: true, whatsappId: 'wa-x' });
        sendGuard.setWhatsAppStateProvider(() => 'ready');
        try {
            const api = await authedRequest(app, 'superadmin');
            const res = await api.post('/api/campaigns/test-send').send({ phone: P(50), text: 'test' }).expect(200);
            expect(res.body).toMatchObject({ success: true, unconfirmed: false });
            expect(run).toHaveBeenCalledWith(
                expect.objectContaining({ to: P(50), chatId: `${P(50)}@c.us`, text: 'test', campaignId: null }),
                30000,
            );
            expect((await q('SELECT count(*)::int AS n FROM campaigns WHERE name LIKE $1', ['Test: %']))[0].n).toBe(0);
        } finally {
            sendGuard.setWhatsAppStateProvider(null);
        }
    });
});
