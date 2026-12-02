/**
 * B-4.3 templates domain (tests first): written against the db.js adapter versions and kept green after
 * the port to core/repositories/templates.js. Exact result shapes are pinned, including what PostgreSQL
 * returns today (COUNT/SUM as strings, DATE() as a JS Date).
 * Analytics rows use timestamps in March 2001 so date-filtered aggregates only see this file's rows.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const N1 = '8801788000101';
const N2 = '8801788000102';
const START = '2001-03-01T00:00:00Z';
const END = '2001-03-31T23:59:59Z';
const ids = {};

const q = async (sql, params) => (await testQuery(sql, params)).rows;
const cleanup = async () => {
    await testQuery("DELETE FROM template_analytics WHERE template_id IN (SELECT id FROM templates WHERE title LIKE 'b43tpl%')");
    await testQuery("DELETE FROM templates WHERE title LIKE 'b43tpl%'");
    await testQuery('DELETE FROM messages WHERE number = ANY($1)', [[N1, N2]]);
    await testQuery('DELETE FROM customers WHERE number = ANY($1)', [[N1, N2]]);
};

beforeAll(async () => {
    await cleanup();
    await testQuery(`INSERT INTO customers (name, number, tags) VALUES ('Tag A', $1, '["VIP","Lead"]'), ('No Tags', $2, '[]')`, [N1, N2]);
    [ids.t1] = (await q("INSERT INTO templates (title, content, category) VALUES ('b43tpl Alpha', 'Hello', 'Promo') RETURNING id")).map((r) => r.id);
    [ids.t2] = (await q("INSERT INTO templates (title, content, category) VALUES ('b43tpl Beta', 'Hi', 'General') RETURNING id")).map((r) => r.id);
    const msg = async (number, mediaType) => (await q("INSERT INTO messages (number, text, status, type, media_type) VALUES ($1, 'x', 'sent', 'sent', $2) RETURNING id", [number, mediaType]))[0].id;
    ids.m1 = await msg(N1, 'image/jpeg');
    ids.m2 = await msg(N1, null);
    ids.m3 = await msg(N2, null);
    ids.m4 = await msg(N2, null);
    const ta = (tid, mid, wid, status, responded, ts) => testQuery(
        `INSERT INTO template_analytics (template_id, message_id, whatsapp_id, status, responded, "timestamp") VALUES ($1,$2,$3,$4,$5,${ts})`,
        [tid, mid, wid, status, responded]);
    await ta(ids.t1, ids.m1, 'b43_wid_a1', 'read', 1, "'2001-03-05T10:15:00Z'");
    await ta(ids.t1, ids.m2, 'b43_wid_a2', 'delivered', 0, "'2001-03-05T14:00:00Z'");
    await ta(ids.t1, ids.m3, 'b43_wid_a3', 'sent', 0, "'2001-03-06T10:30:00Z'");
    await ta(ids.t2, ids.m3, null, 'sent', 0, "'2001-03-06T11:00:00Z'");
    await ta(ids.t2, ids.m4, 'b43_wid_r1', 'sent', 0, "now() - interval '2 hours'");
    await ta(ids.t2, ids.m4, 'b43_wid_r2', 'sent', 0, "now() - interval '1 hour'");
    await ta(ids.t2, ids.m4, 'b43_wid_r3', 'sent', 0, "now() - interval '2 days'");
});
afterAll(cleanup);

describe('template CRUD and attachments', () => {
    let id;
    test('addTemplate with one file: { id }; read back with attachments [{url, type}]', async () => {
        const out = await db.addTemplate('b43tpl Single', 'Body', 'Promo', '/uploads/one.jpg', 'image/jpeg');
        expect(Object.keys(out)).toEqual(['id']);
        expect(Number.isInteger(out.id)).toBe(true);
        id = out.id;
        const t = await db.getTemplateById(id);
        expect(t).toMatchObject({ id, title: 'b43tpl Single', content: 'Body', category: 'Promo', media_path: '/uploads/one.jpg', media_type: 'image/jpeg', usage_count: 0, is_pinned: 0 });
        expect(t.attachments).toEqual([{ url: '/uploads/one.jpg', type: 'image/jpeg' }]);
    });

    test('defaults: category General, no media -> attachments []', async () => {
        const { id: plain } = await db.addTemplate('b43tpl Plain', 'Text only');
        const t = await db.getTemplateById(plain);
        expect(t).toMatchObject({ category: 'General', media_path: null, media_type: null, attachments: [] });
    });

    test('several attachments are stored as JSON; readers expose the first as media_path/type', async () => {
        const atts = [{ url: '/uploads/a.png', type: 'image/png' }, { url: '/uploads/b.pdf', type: 'application/pdf' }];
        const { id: multi } = await db.addTemplate('b43tpl Multi', 'Two files', 'Promo', null, null, atts);
        expect((await q('SELECT media_path FROM templates WHERE id = $1', [multi]))[0].media_path).toBe(JSON.stringify(atts));
        const t = await db.getTemplateById(multi);
        expect(t).toMatchObject({ media_path: '/uploads/a.png', media_type: 'image/png', attachments: atts });
        const listed = (await db.getTemplates()).find((x) => x.id === multi);
        expect(listed).toMatchObject({ media_path: '/uploads/a.png', media_type: 'image/png', attachments: atts });
    });

    test('legacy values: a JSON non-array and an empty JSON array', async () => {
        const [legacy] = await q("INSERT INTO templates (title, content, media_path, media_type) VALUES ('b43tpl Legacy', 'x', '\"quoted\"', 'image/jpeg') RETURNING id");
        expect((await db.getTemplateById(legacy.id)).attachments).toEqual([{ url: '"quoted"', type: 'image/jpeg' }]);
        const [empty] = await q("INSERT INTO templates (title, content, media_path, media_type) VALUES ('b43tpl Empty', 'x', '[]', null) RETURNING id");
        expect(await db.getTemplateById(empty.id)).toMatchObject({ media_path: '[]', attachments: [] });
    });

    test('updateTemplate: plain fields, then attachments, then [] clears the media', async () => {
        expect(await db.updateTemplate(id, 'b43tpl Single 2', 'Body 2', 'News', '/uploads/two.jpg', 'image/jpeg')).toEqual({ success: true });
        expect(await db.getTemplateById(id)).toMatchObject({ title: 'b43tpl Single 2', content: 'Body 2', category: 'News', media_path: '/uploads/two.jpg' });

        const atts = [{ url: '/uploads/c.jpg', type: 'image/jpeg' }];
        await db.updateTemplate(id, 'b43tpl Single 2', 'Body 2', 'News', null, null, atts);
        expect((await db.getTemplateById(id)).attachments).toEqual(atts);

        await db.updateTemplate(id, 'b43tpl Single 2', 'Body 2', 'News', '/ignored.jpg', null, []);
        expect(await db.getTemplateById(id)).toMatchObject({ media_path: null, attachments: [] });
    });

    test('usage counter and pin', async () => {
        expect(await db.incrementTemplateUsage(id)).toEqual({ changes: 1 });
        expect(await db.incrementTemplateUsage(id)).toEqual({ changes: 1 });
        expect(await db.toggleTemplatePin(id, true)).toEqual({ success: true, changes: 1 });
        expect(await db.getTemplateById(id)).toMatchObject({ usage_count: 2, is_pinned: 1 });
        expect(await db.toggleTemplatePin(id, 0)).toEqual({ success: true, changes: 1 });
        expect((await db.getTemplateById(id)).is_pinned).toBe(0);
        expect(await db.incrementTemplateUsage(-1)).toEqual({ changes: 0 });
    });

    test('getTemplates lists newest first; delete; a missing id is null', async () => {
        const list = await db.getTemplates();
        const ours = list.filter((t) => t.title.startsWith('b43tpl'));
        const times = ours.map((t) => new Date(t.created_at).getTime());
        expect([...times].sort((a, b) => b - a)).toEqual(times);
        expect(await db.deleteTemplate(id)).toEqual({ success: true });
        expect(await db.getTemplateById(id)).toBeNull();
        expect(await db.deleteTemplate(id)).toEqual({ success: true }); // same answer when nothing was deleted
    });
});

describe('template analytics', () => {
    test('addTemplateAnalytic { id } and updateTemplateAnalyticStatus { changes }', async () => {
        const out = await db.addTemplateAnalytic(ids.t2, ids.m4, 'b43_wid_new');
        expect(Object.keys(out)).toEqual(['id']);
        expect(Number.isInteger(out.id)).toBe(true);
        const row = (await q('SELECT status, responded FROM template_analytics WHERE id = $1', [out.id]))[0];
        expect(row).toEqual({ status: 'sent', responded: 0 });
        expect(await db.updateTemplateAnalyticStatus('b43_wid_new', 'delivered')).toEqual({ changes: 1 });
        expect(await db.updateTemplateAnalyticStatus('b43_wid_none', 'read')).toEqual({ changes: 0 });
        await testQuery("DELETE FROM template_analytics WHERE whatsapp_id = 'b43_wid_new'");
    });

    test('recordTemplateResponse marks only the newest unanswered send of the last 24 h', async () => {
        const responded = async () => (await q("SELECT whatsapp_id FROM template_analytics WHERE whatsapp_id LIKE 'b43_wid_r%' AND responded = 1 ORDER BY whatsapp_id")).map((r) => r.whatsapp_id);
        expect(await db.recordTemplateResponse(N2)).toEqual({ changes: 1 });
        expect(await responded()).toEqual(['b43_wid_r2']);
        expect(await db.recordTemplateResponse(N2)).toEqual({ changes: 1 });
        expect(await responded()).toEqual(['b43_wid_r1', 'b43_wid_r2']);
        expect(await db.recordTemplateResponse(N2)).toEqual({ changes: 0 }); // r3 is older than a day
        expect(await db.recordTemplateResponse('8801788000999')).toEqual({ changes: 0 });
    });

    test('getTemplateAnalytics per template (counts as strings), with and without filters', async () => {
        const one = await db.getTemplateAnalytics(ids.t1, START, END);
        expect(one).toEqual([{ id: ids.t1, title: 'b43tpl Alpha', category: 'Promo', total_sent: '3', delivered: '2', read: '1', responses: '1' }]);
        const all = await db.getTemplateAnalytics();
        expect(all.find((r) => r.id === ids.t2)).toMatchObject({ title: 'b43tpl Beta', total_sent: '4' });
        expect(await db.getTemplateAnalytics(ids.t1, '2002-01-01', null)).toEqual([]);
    });

    test('getTemplateInteractionDetails: newest first, with contact names', async () => {
        const rows = await db.getTemplateInteractionDetails(ids.t1);
        expect(rows.map((r) => [r.whatsapp_id, r.status, r.responded, r.number, r.contact_name])).toEqual([
            ['b43_wid_a3', 'sent', 0, N2, 'No Tags'],
            ['b43_wid_a2', 'delivered', 0, N1, 'Tag A'],
            ['b43_wid_a1', 'read', 1, N1, 'Tag A'],
        ]);
        expect(rows[0].timestamp).toBeInstanceOf(Date);
    });

    test('getPeakHourAnalytics groups by the 2-digit hour of the DB time zone', async () => {
        const hours = (await q(`SELECT to_char("timestamp", 'HH24') AS h, count(*)::int AS n FROM template_analytics WHERE template_id = $1 GROUP BY h ORDER BY h`, [ids.t1]));
        const rows = await db.getPeakHourAnalytics(ids.t1, START, END);
        expect(rows.map((r) => [r.hour, Number(r.total_sent)])).toEqual(hours.map((h) => [h.h, h.n]));
        expect(rows.every((r) => typeof r.hour === 'string' && r.hour.length === 2)).toBe(true);
        expect(rows.reduce((s, r) => s + Number(r.responses), 0)).toBe(1);
        expect(await db.getPeakHourAnalytics(null, START, END)).toEqual(expect.arrayContaining(rows.map((r) => expect.objectContaining({ hour: r.hour }))));
        expect(await db.getPeakHourAnalytics(ids.t1)).toHaveLength(rows.length);
    });

    test('getMediaPerformanceAnalytics: text for messages without media', async () => {
        const rows = await db.getMediaPerformanceAnalytics(START, END);
        expect(rows).toEqual(expect.arrayContaining([
            { media_type: 'image/jpeg', total_sent: '1', delivered: '1', read: '1', responses: '1' },
            { media_type: 'text', total_sent: '3', delivered: '1', read: '0', responses: '0' },
        ]));
    });

    test('getAudiencePerformanceAnalytics splits tags; customers without tags count as Untagged', async () => {
        const rows = await db.getAudiencePerformanceAnalytics(START, END);
        const byTag = Object.fromEntries(rows.map((r) => [r.tag, r]));
        // Pinned as today: SUM/COUNT arrive as strings, so the per-tag totals are string-concatenated
        expect(byTag.VIP).toEqual({ tag: 'VIP', total_sent: '02', delivered: '02', read: '01', responses: '01' });
        expect(byTag.Lead).toEqual({ tag: 'Lead', total_sent: '02', delivered: '02', read: '01', responses: '01' });
        expect(byTag.Untagged).toEqual({ tag: 'Untagged', total_sent: '02', delivered: '00', read: '00', responses: '00' });
    });
});

describe('smart bulk delete queries', () => {
    test('getDeleteCandidates by status filter and numbers; rows without whatsapp id are skipped', async () => {
        const wids = async (status, numbers) => (await db.getDeleteCandidates([ids.t1, ids.t2], status, numbers))
            .filter((r) => String(r.whatsapp_id).startsWith('b43_wid_a')).map((r) => r.whatsapp_id);
        expect(await wids('all')).toEqual(['b43_wid_a3', 'b43_wid_a2', 'b43_wid_a1']);
        expect(await wids('not_read')).toEqual(['b43_wid_a3', 'b43_wid_a2']);
        expect(await wids('not_delivered')).toEqual(['b43_wid_a3']);
        expect(await wids('not_replied')).toEqual(['b43_wid_a3', 'b43_wid_a2']);
        expect(await wids('all', [N1])).toEqual(['b43_wid_a2', 'b43_wid_a1']);
        const row = (await db.getDeleteCandidates([ids.t1], 'all', [N1]))[0];
        expect(row).toEqual({ whatsapp_id: 'b43_wid_a2', status: 'delivered', responded: 0, number: N1, message_preview: 'x', message_id: ids.m2, contact_name: 'Tag A', template_title: 'b43tpl Alpha' });
        expect(await db.getDeleteCandidates([], 'all')).toEqual([]);
        expect(await db.getDeleteCandidates(null, 'all')).toEqual([]);
    });

    test('getTemplateSendGroups groups recipients by template and send date (newest date first)', async () => {
        const out = await db.getTemplateSendGroups([ids.t1]);
        expect(out).toHaveLength(1);
        expect(out[0]).toMatchObject({ templateId: ids.t1, templateTitle: 'b43tpl Alpha' });
        const groups = out[0].sendGroups;
        expect(groups.map((g) => g.recipients.map((r) => r.whatsappId))).toEqual([['b43_wid_a3'], ['b43_wid_a2', 'b43_wid_a1']]);
        expect(groups[0].sendDate).toBeInstanceOf(Date); // DATE() arrives as a JS Date
        expect(groups[1].recipients[0]).toEqual({ number: N1, name: 'Tag A', whatsappId: 'b43_wid_a2' });
        expect(await db.getTemplateSendGroups([])).toEqual([]);
    });
});
