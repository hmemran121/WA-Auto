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

test('whatsapp-web.js 1.34.8 from the npm registry, with the socket fix patch applied', () => {
    const pkg = require('whatsapp-web.js/package.json');
    expect(pkg.version).toBe('1.34.8');
    const lock = JSON.parse(fs.readFileSync(path.join(__dirname, '..', '..', 'package-lock.json'), 'utf8'));
    // registry tarball, not git+ssh (the VPS has no GitHub SSH key)
    expect(lock.packages['node_modules/whatsapp-web.js'].resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
    // voice/media send fix is upstream in 1.34.8
    const utils = fs.readFileSync(path.join(libDir, 'Utils.js'), 'utf8');
    expect(utils).toMatch(/if \(message\.__x_id\) \{\s*delete message\.__x_id;/);
    // upstream #201990 (new login page socket state), applied by patch-package on install
    const client = fs.readFileSync(path.join(libDir, '..', '..', 'Client.js'), 'utf8');
    expect(client).toContain("window.location.pathname.startsWith('/login')");
    expect(fs.existsSync(path.join(__dirname, '..', '..', 'patches', 'whatsapp-web.js+1.34.8.patch'))).toBe(true);
});

test('the worker gives our page code window.Store on every new document', () => {
    const worker = fs.readFileSync(path.join(__dirname, '..', '..', 'whatsapp-service.js'), 'utf8');
    expect(worker).toMatch(/evalOnNewDoc:\s*exposeStoreCompat/);
});
