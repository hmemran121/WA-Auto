/**
 * Media fixes: incoming media assets are stored (media_assets has no id column), and the
 * whatsapp-web.js patch (media send fix backported from v1.34.8) is applied by postinstall.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const db = require('../../db');
const { testQuery } = require('../helpers/test-db');

const libDir = path.join(__dirname, '..', '..', 'node_modules', 'whatsapp-web.js', 'src', 'util', 'Injected');

test('saveAsset stores and updates a media asset (no "column id does not exist")', async () => {
    const hash = `testhash_${Date.now()}`;
    await testQuery('DELETE FROM media_assets WHERE hash = $1', [hash]);
    await expect(db.saveAsset({ hash, url: '/uploads/a.ogg', type: 'audio/ogg', filename: 'a.ogg' })).resolves.toMatchObject({ success: true });
    await expect(db.saveAsset({ hash, url: '/uploads/b.ogg', type: 'audio/ogg', filename: 'b.ogg' })).resolves.toMatchObject({ success: true });
    const { rows } = await testQuery('SELECT url FROM media_assets WHERE hash = $1', [hash]);
    expect(rows).toEqual([{ url: '/uploads/b.ogg' }]);
});

test('whatsapp-web.js patch is applied (voice/media send fix + setPushname guard)', () => {
    const utils = fs.readFileSync(path.join(libDir, 'Utils.js'), 'utf8');
    expect(utils).toMatch(/if \(message\.__x_id\) \{\s*delete message\.__x_id;/);
    const store = fs.readFileSync(path.join(libDir, 'Store.js'), 'utf8');
    expect(store).toContain("window.require('WAWebSetPushnameConnAction')?.setPushname");
    expect(fs.existsSync(path.join(__dirname, '..', '..', 'patches', 'whatsapp-web.js+1.34.6.patch'))).toBe(true);
});
