// B-5.4 regression: code moved out of server.js kept `require('./utils/...')` paths that no longer
// resolved from the new folder. Lazy requires (inside handlers) fail only at runtime, so every relative
// require in the backend's own code must resolve.
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const DIRS = ['socket', 'workers', 'routes', 'core', 'modules', 'utils'];
const walk = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { withFileTypes: true }) : [])
    .flatMap((e) => (e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(d, e.name)))
        : e.name.endsWith('.js') ? [path.join(d, e.name)] : []));

test('every relative require() in backend code resolves from its own file', () => {
    const files = [path.join(ROOT, 'server.js'), ...DIRS.flatMap((d) => walk(path.join(ROOT, d)))];
    expect(files.length).toBeGreaterThan(50);
    const broken = [];
    for (const f of files) {
        const src = fs.readFileSync(f, 'utf8').replace(/^\s*(\/\/|\*).*$/gm, '');
        for (const m of src.matchAll(/require\(\s*['"](\.\.?\/[^'"]+)['"]\s*\)/g)) {
            try { require.resolve(path.resolve(path.dirname(f), m[1])); } catch (e) { broken.push(`${path.relative(ROOT, f)} -> ${m[1]}`); }
        }
    }
    expect(broken).toEqual([]);
});
