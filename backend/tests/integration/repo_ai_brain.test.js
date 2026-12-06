/**
 * B-4.3 AI brain domain (tests first): business profile, AI product catalog, knowledge documents and pins,
 * product categories, crawler frontier and intents of db.js, written against the adapter versions and kept
 * green after the port to core/repositories/ai-brain.js. Result shapes are pinned exactly, including the odd
 * ones (a missing product is `undefined`; counts are strings).
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const TAG = 'b43brain';
const q = async (sql, params) => (await testQuery(sql, params)).rows;
let profileExisted = false;

const cleanup = async () => {
    await testQuery('DELETE FROM knowledge_pins WHERE knowledge_id IN (SELECT id FROM knowledge_documents WHERE title LIKE $1)', [`${TAG}%`]);
    await testQuery('DELETE FROM knowledge_documents WHERE title LIKE $1', [`${TAG}%`]);
    await testQuery('DELETE FROM intelligent_product_catalog WHERE name LIKE $1', [`${TAG}%`]);
    await testQuery('DELETE FROM product_categories WHERE name LIKE $1', [`${TAG}%`]);
    await testQuery('DELETE FROM crawler_frontier WHERE process_id LIKE $1', [`${TAG}%`]);
    await testQuery('DELETE FROM intelligent_intents WHERE intent_tag LIKE $1', [`${TAG.toUpperCase()}%`]);
};

beforeAll(async () => {
    await cleanup();
    profileExisted = (await q('SELECT id FROM business_profiles LIMIT 1')).length > 0;
});
afterAll(async () => {
    await cleanup();
    if (!profileExisted) await testQuery('DELETE FROM business_profiles');
});

describe('business profile', () => {
    test('get (empty → {}), save inserts the first time and updates after', async () => {
        if (profileExisted) return; // the shared test database already has one: do not touch it
        expect(await db.getBusinessProfile()).toEqual({});
        const created = await db.saveBusinessProfile({ company_name: `${TAG} Ltd`, delivery_charge_inside: '60', ai_auto_reply_enabled: 'true' });
        expect(Object.keys(created)).toEqual(['success', 'id']);
        expect(created.success).toBe(true);
        expect(await db.getBusinessProfile()).toMatchObject({ id: created.id, company_name: `${TAG} Ltd`, delivery_charge_inside: '60', ai_auto_reply_enabled: 'true', about_text: null });
        expect(await db.saveBusinessProfile({ about_text: 'about', company_name: undefined })).toEqual({ success: true, id: created.id });
        const p = await db.getBusinessProfile();
        expect(p).toMatchObject({ company_name: `${TAG} Ltd`, about_text: 'about' });
        expect(p.updated_at).toBeInstanceOf(Date);
        expect(await db.saveBusinessProfile({})).toEqual({ success: true, id: created.id });
    });
});

describe('product categories', () => {
    test('add, list by name, update, delete (products lose the category)', async () => {
        const { id: b } = await db.addCategory({ name: `${TAG}_b`, shipping_inside: '50', shipping_outside: '100', special_policy: 'p' });
        const { id: a } = await db.addCategory({ name: `${TAG}_a` });
        const mine = (await db.getCategories()).filter((c) => c.name.startsWith(TAG));
        expect(mine.map((c) => c.id)).toEqual([a, b]);
        expect(mine[1]).toMatchObject({ shipping_inside: '50', shipping_outside: '100', special_policy: 'p' });
        expect(await db.updateCategory(a, { shipping_inside: '70' })).toEqual({ success: true });
        expect(await db.updateCategory(a, {})).toEqual({ success: true });
        expect((await q('SELECT shipping_inside FROM product_categories WHERE id = $1', [a]))[0].shipping_inside).toBe('70');
        const { id: prod } = await db.addAIProduct({ name: `${TAG}_catprod`, category_id: a, technical_attributes: '{}' });
        expect(await db.deleteCategory(a)).toEqual({ success: true });
        expect((await q('SELECT category_id FROM intelligent_product_catalog WHERE id = $1', [prod]))[0].category_id).toBeNull();
        expect(await q('SELECT id FROM product_categories WHERE id = $1', [a])).toHaveLength(0);
    });
});

describe('AI products', () => {
    test('add + get by id: variants normalised to { items }, category name joined; missing id is undefined', async () => {
        const { id: cat } = await db.addCategory({ name: `${TAG}_cat`, shipping_inside: '40' });
        const out = await db.addAIProduct({ name: `${TAG}_shirt`, sku: 'S1', price: '500', description: 'blue shirt', variants: [{ name: 'M', stock: 2 }], category_id: cat, technical_attributes: 'Fabric: Cotton | Fit: Slim' });
        expect(Object.keys(out)).toEqual(['id']);
        const p = await db.getAIProductById(out.id);
        expect(p).toMatchObject({ name: `${TAG}_shirt`, sku: 'S1', price: '500', category_name: `${TAG}_cat`, variants: { items: [{ name: 'M', stock: 2 }] }, source: 'manual', manual_override: 1, technical_attributes: 'Fabric: Cotton | Fit: Slim' });
        expect(p).not.toHaveProperty('shipping_inside');
        expect(await db.getAIProductById(999999999)).toBeUndefined();
        // object variants stay as they are; no variants → {}
        const { id: o } = await db.addAIProduct({ name: `${TAG}_obj`, variants: { items: [], note: 1 }, technical_attributes: '{}' });
        expect((await db.getAIProductById(o)).variants).toEqual({ items: [], note: 1 });
        const { id: none } = await db.addAIProduct({ name: `${TAG}_none`, specifications: 'Weight: 250g' });
        const n = await db.getAIProductById(none);
        expect(n.variants).toEqual({});
        expect(n.technical_attributes).toBe('Weight: 250g');
    });

    test('add with no technical attributes works and stores an empty text (the AI Brain form and crawler do this)', async () => {
        const { id } = await db.addAIProduct({ name: `${TAG}_nospecs` });
        expect((await db.getAIProductById(id)).technical_attributes).toBe('');
    });

    test('technical_attributes is TEXT with no default (migration 1766361600000)', async () => {
        const [col] = await q(`SELECT data_type, column_default FROM information_schema.columns
                                WHERE table_name = 'intelligent_product_catalog' AND column_name = 'technical_attributes'`);
        expect(col).toEqual({ data_type: 'text', column_default: null });
        const [{ id }] = await q(`INSERT INTO intelligent_product_catalog (name) VALUES ($1) RETURNING id`, [`${TAG}_raw`]);
        expect((await db.getAIProductById(id)).technical_attributes).toBeNull();
    });

    test('list: search / url / category filters, newest first, paging; counts as strings', async () => {
        const { id: cat } = await db.addCategory({ name: `${TAG}_listcat`, shipping_inside: '10', shipping_outside: '20', special_policy: 'sp' });
        const { id: p1 } = await db.addAIProduct({ name: `${TAG}_lamp one`, product_url: 'https://x.test/lamp1', category_id: cat, technical_attributes: '{}' });
        await testQuery(`UPDATE intelligent_product_catalog SET updated_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [p1]);
        const { id: p2 } = await db.addAIProduct({ name: `${TAG}_lamp two`, description: 'desk', category_id: cat, technical_attributes: '{}' });
        const found = await db.getAIProducts({ search: `${TAG}_lamp` });
        expect(found.map((r) => r.id)).toEqual([p2, p1]);
        expect(found[0]).toMatchObject({ category_name: `${TAG}_listcat`, shipping_inside: '10', shipping_outside: '20', special_policy: 'sp', variants: {} });
        expect((await db.getAIProducts({ url: 'https://x.test/lamp1' })).map((r) => r.id)).toEqual([p1]);
        expect((await db.getAIProducts({ category_id: cat })).map((r) => r.id)).toEqual([p2, p1]);
        expect((await db.getAIProducts({ search: `${TAG}_lamp`, limit: 1, offset: 1 })).map((r) => r.id)).toEqual([p1]);
        expect(await db.countAIProducts({ search: `${TAG}_lamp` })).toBe('2');
        expect(await db.countAIProducts({ search: `${TAG}_nothing` })).toBe('0');
        expect(Number(await db.countAIProducts())).toBeGreaterThanOrEqual(2);
        expect(typeof await db.countAIProductsPendingVector()).toBe('string');
    });

    test('update: only given fields; variants recompute stock; stock alone; bad variants JSON keeps going', async () => {
        const { id } = await db.addAIProduct({ name: `${TAG}_upd`, technical_attributes: '{}' });
        expect(await db.updateAIProduct(id, {})).toEqual({ success: true });
        const before = await db.getAIProductById(id);
        expect(await db.updateAIProduct(id, { price: '99', variants: { items: [{ stock: 2 }, { stock_quantity: '3' }, { quantity: 1 }] }, ai_attributes: { k: 1 } })).toEqual({ success: true });
        let p = await db.getAIProductById(id);
        expect(p).toMatchObject({ price: '99', stock_quantity: 6, ai_attributes: { k: 1 }, name: `${TAG}_upd` });
        expect(p.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
        await db.updateAIProduct(id, { variants: [{ stock: 4 }] });
        p = await db.getAIProductById(id);
        expect(p).toMatchObject({ stock_quantity: 4, variants: { items: [{ stock: 4 }] } });
        await db.updateAIProduct(id, { stock_quantity: 9, specifications: 'Stretch: Low' });
        expect(await db.getAIProductById(id)).toMatchObject({ stock_quantity: 9, technical_attributes: 'Stretch: Low' });
        const spy = jest.spyOn(console, 'error').mockImplementation(() => {});
        await expect(db.updateAIProduct(id, { variants: 'not json', stock_quantity: 1 })).rejects.toThrow();
        expect(spy).toHaveBeenCalled();
        spy.mockRestore();
    });

    test('delete one, delete many, delete by search', async () => {
        const ids = [];
        for (const n of ['d1', 'd2', 'd3', 'zz1', 'zz2']) ids.push((await db.addAIProduct({ name: `${TAG}_${n}`, technical_attributes: '{}' })).id);
        expect(await db.deleteAIProduct(ids[0])).toEqual({ success: true, changes: 1 });
        expect(await db.deleteAIProduct(ids[0])).toEqual({ success: true, changes: 0 });
        expect(await db.bulkDeleteAIProducts([])).toEqual({ success: true, changes: 0 });
        expect(await db.bulkDeleteAIProducts(null)).toEqual({ success: true, changes: 0 });
        expect(await db.bulkDeleteAIProducts([ids[1], ids[2]])).toEqual({ success: true, changes: 2 });
        expect(await db.bulkDeleteAIProductsByFilter({ search: `${TAG}_zz` })).toEqual({ success: true, changes: 2 });
    });
});

describe('knowledge documents and pins', () => {
    test('add, list with pins (newest first; only unvectorised), update, usage, pins, delete', async () => {
        const { id: prod } = await db.addAIProduct({ name: `${TAG}_pinprod`, technical_attributes: '{}' });
        const { id: cat } = await db.addCategory({ name: `${TAG}_pincat` });
        const { id: d1 } = await db.addKnowledgeDocument({ title: `${TAG}_d1`, content: 'one' });
        await testQuery(`UPDATE knowledge_documents SET created_at = NOW() - INTERVAL '1 hour' WHERE id = $1`, [d1]);
        const out = await db.addKnowledgeDocument({ title: `${TAG}_d2`, content: 'two', type: 'policy', embedding: '[1]', action_tag: 'X' });
        expect(Object.keys(out)).toEqual(['id']);
        const d2 = out.id;

        expect(await db.syncKnowledgePins(d1, [{ id: prod, type: 'product' }, { id: cat, type: 'category' }])).toEqual({ success: true });
        expect(await db.syncKnowledgePins(d1, [{ id: prod, type: 'product' }])).toEqual({ success: true });
        const docs = (await db.getKnowledgeDocuments()).filter((d) => d.title.startsWith(TAG));
        expect(docs.map((d) => d.id)).toEqual([d2, d1]);
        expect(docs[0]).toMatchObject({ type: 'policy', embedding: '[1]', action_tag: 'X', response_style: 'conversational', is_pinned: 0, usage_count: 0, pinned_items: [] });
        expect(docs[1].pinned_items).toEqual([{ id: prod, type: 'product' }]);
        expect((await db.getKnowledgeDocuments({ onlyUnvectorized: true })).some((d) => d.id === d2)).toBe(false);

        expect(await db.updateKnowledgeDocument(d1, { content: 'uno', is_pinned: 1 })).toEqual({ success: true });
        expect(await db.updateKnowledgeDocument(d1, {})).toEqual({ success: true });
        expect(await db.incrementKnowledgeUsage(d1)).toBe(true);
        const row = (await q('SELECT * FROM knowledge_documents WHERE id = $1', [d1]))[0];
        expect(row).toMatchObject({ content: 'uno', is_pinned: 1, usage_count: 1 });
        expect(row.last_used_at).toBeInstanceOf(Date);

        await db.syncKnowledgePins(d2, [{ id: cat, type: 'category' }]);
        const pins = await db.getPinsForProduct(prod, cat);
        expect(pins.map((p) => [p.id, p.item_type]).sort()).toEqual([[d1, 'product'], [d2, 'category']].sort());
        expect((await db.getPinsForProduct(prod)).map((p) => p.id)).toEqual([d1]);

        await expect(db.syncKnowledgePins(d1, null)).rejects.toThrow(TypeError);
        expect(await db.deleteKnowledgeDocument(d2)).toEqual({ success: true, changes: 1 });
        expect(await db.deleteKnowledgeDocument(d2)).toEqual({ success: true, changes: 0 });
    });

    test('a failed pin insert rolls the whole sync back', async () => {
        const { id: d } = await db.addKnowledgeDocument({ title: `${TAG}_rb`, content: 'x' });
        await db.syncKnowledgePins(d, [{ id: 1, type: 'product' }]);
        await expect(db.syncKnowledgePins(d, [{ id: 2, type: 'product' }, { id: 'not-a-number', type: 'product' }])).rejects.toThrow();
        expect((await q('SELECT item_id FROM knowledge_pins WHERE knowledge_id = $1', [d])).map((r) => r.item_id)).toEqual([1]);
    });
});

describe('crawler frontier', () => {
    test('add (one row per process + URL), check, clear', async () => {
        const pid = `${TAG}_proc`;
        const a = await db.addToFrontier(pid, 'https://x.test/a');
        expect(Object.keys(a)).toEqual(['id']);
        const again = await db.addToFrontier(pid, 'https://x.test/a', 'done');
        expect(again.id).toBe(a.id);
        expect(await db.checkFrontier(pid, 'https://x.test/a')).toBe('done');
        expect(await db.checkFrontier(pid, 'https://x.test/none')).toBeNull();
        await db.addToFrontier(pid, 'https://x.test/b');
        expect(await db.clearFrontier(pid)).toEqual({ changes: 2 });
    });
});

describe('intents', () => {
    test('add (tag upper-cased, media type defaults to image), list by tag, delete', async () => {
        const { id: b } = await db.addIntent({ intent_tag: `${TAG}_b`, media_url: '/m/b.jpg', description: 'b' });
        const { id: a } = await db.addIntent({ intent_tag: `${TAG}_a`, media_url: '/m/a.mp4', media_type: 'video' });
        const mine = (await db.getIntents()).filter((i) => i.intent_tag.startsWith(TAG.toUpperCase()));
        expect(mine.map((i) => i.id)).toEqual([a, b]);
        expect(mine[1]).toMatchObject({ intent_tag: `${TAG.toUpperCase()}_B`, media_type: 'image', description: 'b' });
        expect(mine[0]).toMatchObject({ media_type: 'video', description: null });
        expect(await db.deleteIntent(a)).toBe(true);
        expect(await db.deleteIntent(a)).toBe(true);
    });
});
