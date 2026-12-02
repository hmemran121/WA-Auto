#!/usr/bin/env node
/**
 * npm run status — a short, always-current project status (instead of numbers stored in docs that go stale).
 *
 *   git: branch, last commits, uncommitted files
 *   migrations: files on disk vs the newest applied in the DB of backend/.env (READ ONLY; "n/a" if unreachable)
 *   frontend type-check baseline
 *   doc size budgets (docs/NOW.md, handoff, plan files): OVER means "trim it now"
 *
 * Tests are not run here (slow): use `npm test`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { execSync } = require('child_process');
const { Client } = require('pg');
const { getPgConfig, BACKEND_DIR } = require('./db/pg-env');

const ROOT = path.resolve(BACKEND_DIR, '..');
const sh = (cmd) => { try { return execSync(cmd, { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch (e) { return ''; } };

const BUDGETS = [
    ['docs/NOW.md', 15],
    ['docs/REMEDIATION_HANDOFF.md', 60],
    ['docs/plan/README.md', 25],
    ['docs/plan/B5.md', 40],
    ['docs/plan/B4.md', 40],
    ['docs/plan/followups.md', 30],
    ['docs/plan/rollout.md', 40],
];

(async () => {
    const out = [];
    out.push(`git      ${sh('git rev-parse --abbrev-ref HEAD')} · ${sh('git status --porcelain').split('\n').filter((l) => l && !l.includes('.claude/')).length} uncommitted`);
    sh('git log -5 --format=%h%x20%s').split('\n').forEach((l) => out.push(`         ${l.slice(0, 100)}`));

    const files = fs.readdirSync(path.join(BACKEND_DIR, 'migrations')).filter((f) => /^\d+_.*\.(sql|js)$/.test(f)).sort();
    const newest = files[files.length - 1].replace(/\.(sql|js)$/, '');
    let applied = 'n/a';
    const cfg = getPgConfig();
    const client = new Client({ ...cfg, connectionTimeoutMillis: 3000 });
    try {
        await client.connect();
        await client.query('SET default_transaction_read_only = on');
        const r = await client.query('SELECT name FROM pgmigrations ORDER BY id DESC LIMIT 1');
        const n = await client.query('SELECT count(*)::int AS n FROM pgmigrations');
        applied = `${r.rows[0] ? r.rows[0].name : 'none'} (${n.rows[0].n} applied in ${cfg.database || 'DATABASE_URL'})`;
    } catch (e) {
        applied = `n/a (${e.code || e.message})`;
    } finally {
        await client.end().catch(() => {});
    }
    out.push(`migrate  ${files.length} files, newest ${newest}`);
    out.push(`         db: ${applied}${applied.startsWith(newest) ? ' ✓ up to date' : ''}`);

    try {
        const { maxErrors } = JSON.parse(fs.readFileSync(path.join(ROOT, 'frontend', 'typecheck-baseline.json'), 'utf8'));
        out.push(`types    baseline ${maxErrors} (npm --prefix frontend run typecheck:ratchet)`);
    } catch (e) { out.push('types    baseline n/a'); }

    const over = [];
    BUDGETS.forEach(([file, max]) => {
        const p = path.join(ROOT, file);
        if (!fs.existsSync(p)) return;
        const lines = fs.readFileSync(p, 'utf8').trimEnd().split('\n').length;
        if (lines > max) over.push(`${file} ${lines}/${max}`);
    });
    out.push(`docs     ${over.length ? `OVER budget: ${over.join(', ')}` : 'all within budget'}`);
    out.push('tests    not run here — npm test');
    console.log(out.join('\n'));
})();
