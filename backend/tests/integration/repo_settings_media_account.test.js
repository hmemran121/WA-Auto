/**
 * B-4.3 (tests first): db.js settings, media assets and WhatsApp account functions. Written against
 * the callback/adapter versions, kept green after they became repositories re-exported by db.js.
 */
'use strict';

const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const P = 'b43_test_';
const cleanup = async () => {
    await testQuery('DELETE FROM app_settings WHERE key LIKE $1', [`${P}%`]);
    await testQuery('DELETE FROM media_assets WHERE hash LIKE $1', [`${P}%`]);
};
let savedAccounts = [];

beforeAll(async () => {
    await cleanup();
    savedAccounts = (await testQuery('SELECT * FROM whatsapp_accounts')).rows;
    await testQuery('DELETE FROM whatsapp_accounts');
});
afterAll(async () => {
    await cleanup();
    await testQuery('DELETE FROM whatsapp_accounts');
    for (const a of savedAccounts) {
        await testQuery('INSERT INTO whatsapp_accounts (id, tenant_id, wid, number, name, platform, last_active, status) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)',
            [a.id, a.tenant_id, a.wid, a.number, a.name, a.platform, a.last_active, a.status]);
    }
});

describe('settings', () => {
    test('get / set / getAll shapes', async () => {
        expect(await db.getSetting(`${P}missing`)).toBeNull();
        expect(await db.setSetting(`${P}k`, 12)).toEqual({ success: true });
        expect(await db.getSetting(`${P}k`)).toBe('12');
        await db.setSetting(`${P}k`, 'again');
        expect(await db.getSetting(`${P}k`)).toBe('again');
        const all = await db.getAllSettings();
        expect(all[`${P}k`]).toBe('again');
        expect(Object.values(all).every((v) => typeof v === 'string')).toBe(true);
    });
});

describe('media assets (SIS)', () => {
    test('a missing hash resolves undefined (callers test it with assetFileExists)', async () => {
        expect(await db.getAssetByHash(`${P}none`)).toBeUndefined();
    });

    test('saveAsset inserts, then upserts by hash; protection defaults to 0', async () => {
        expect(await db.saveAsset({ hash: `${P}h1`, url: '/uploads/a.jpg', type: 'image/jpeg', filename: 'a.jpg' })).toEqual({ success: true });
        const row = await db.getAssetByHash(`${P}h1`);
        expect(row).toMatchObject({ hash: `${P}h1`, url: '/uploads/a.jpg', type: 'image/jpeg', filename: 'a.jpg', is_protected: 0 });
        expect(row.created_at).toBeInstanceOf(Date);

        await db.saveAsset({ hash: `${P}h1`, url: '/uploads/b.png', type: 'image/png', filename: 'b.png', is_protected: 1 });
        expect(await db.getAssetByHash(`${P}h1`)).toMatchObject({ url: '/uploads/b.png', type: 'image/png', filename: 'b.png', is_protected: 1 });
        expect((await testQuery('SELECT count(*)::int AS n FROM media_assets WHERE hash = $1', [`${P}h1`])).rows[0].n).toBe(1);
    });

    test('markAssetProtected by url reports whether a row changed', async () => {
        await db.saveAsset({ hash: `${P}h2`, url: '/uploads/b43-c.jpg', type: 'image/jpeg', filename: 'c.jpg' });
        expect(await db.markAssetProtected('/uploads/b43-c.jpg', true)).toEqual({ success: true });
        expect((await db.getAssetByHash(`${P}h2`)).is_protected).toBe(1);
        expect(await db.markAssetProtected('/uploads/b43-c.jpg', false)).toEqual({ success: true });
        expect((await db.getAssetByHash(`${P}h2`)).is_protected).toBe(0);
        expect(await db.markAssetProtected('/uploads/b43-nothing.jpg', true)).toEqual({ success: false });
    });

    test('daily cleanup queries: unprotected assets only, delete by hash', async () => {
        const repo = require('../../core/repositories/media-assets');
        await db.markAssetProtected('/uploads/b43-c.jpg', true);
        await db.saveAsset({ hash: `${P}h3`, url: '/uploads/b43-d.jpg', type: 'image/jpeg', filename: 'd.jpg' });
        const unprotected = (await repo.getUnprotectedAssets()).map((a) => a.hash);
        expect(unprotected).toContain(`${P}h3`);
        expect(unprotected).not.toContain(`${P}h1`); // saved with is_protected 1 above
        expect(unprotected).not.toContain(`${P}h2`);
        expect(await repo.deleteAssetByHash(`${P}h3`)).toBe(1);
        expect(await repo.deleteAssetByHash(`${P}h3`)).toBe(0);
        expect(await db.getAssetByHash(`${P}h3`)).toBeUndefined();
    });
});

describe('WhatsApp account', () => {
    test('no account: null', async () => {
        expect(await db.getConnectedAccount()).toBeNull();
    });

    test('updateConnectedAccount inserts, then updates the same wid; the newest is returned', async () => {
        const first = await db.updateConnectedAccount({ wid: 'b43_1@c.us', number: '8801700000001', name: 'Shop A', platform: 'smba' });
        expect(Number.isInteger(first.id)).toBe(true);

        const again = await db.updateConnectedAccount({ wid: 'b43_1@c.us', number: '8801700000001', name: 'Shop A renamed', platform: 'smba' });
        expect(again.id).toBe(first.id);
        expect((await testQuery('SELECT count(*)::int AS n FROM whatsapp_accounts')).rows[0].n).toBe(1);
        expect(await db.getConnectedAccount()).toMatchObject({ id: first.id, wid: 'b43_1@c.us', name: 'Shop A renamed', platform: 'smba' });

        await new Promise((r) => setTimeout(r, 20));
        await db.updateConnectedAccount({ wid: 'b43_2@c.us', number: '8801700000002', name: 'Shop B', platform: 'android' });
        expect((await db.getConnectedAccount()).wid).toBe('b43_2@c.us');
    });

    test('clearConnectedAccount removes every account', async () => {
        expect(await db.clearConnectedAccount()).toEqual({ success: true });
        expect(await db.getConnectedAccount()).toBeNull();
    });
});
