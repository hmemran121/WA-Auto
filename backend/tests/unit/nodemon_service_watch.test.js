// The WhatsApp worker runs under its own nodemon config (nodemon.service.json) that watches only the
// worker's files: a hub-only edit must not restart it (2026-12-03: restarts before READY logged the
// WhatsApp session out). This keeps that watch list equal to the worker's local require tree.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');

const requireTree = (entry) => {
    const seen = new Set();
    const walk = (file) => {
        if (seen.has(file)) return;
        seen.add(file);
        const src = fs.readFileSync(file, 'utf8');
        for (const m of src.matchAll(/require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
            try { walk(require.resolve(path.resolve(path.dirname(file), m[1]))); } catch (e) { /* optional require */ }
        }
    };
    walk(path.join(ROOT, entry));
    return [...seen].map((f) => path.relative(ROOT, f).split(path.sep).join('/')).sort();
};

test('nodemon.service.json watches exactly the files whatsapp-service.js loads', () => {
    const config = JSON.parse(fs.readFileSync(path.join(ROOT, 'nodemon.service.json'), 'utf8'));
    expect([...config.watch].sort()).toEqual(requireTree('whatsapp-service.js'));
    expect(config.ext).toBe('js');
});

test('the worker script uses that config; the hub keeps the broad one', () => {
    const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    expect(scripts.service).toContain('--config nodemon.service.json');
    expect(scripts.service).toContain('whatsapp-service.js');
    expect(scripts.dev).toContain('--config nodemon.json');
});

test('the worker does not load the hub (db.js, server.js)', () => {
    const tree = requireTree('whatsapp-service.js');
    expect(tree).not.toContain('db.js');
    expect(tree).not.toContain('server.js');
});
