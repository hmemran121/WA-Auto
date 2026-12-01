#!/usr/bin/env node
/**
 * Opening-balance reconcile report (Phase B-1). READ ONLY: one REPEATABLE READ READ ONLY
 * transaction, rolled back; refuses to continue if the session is not read-only.
 *
 *   node scripts/reports/opening-balance-reconcile.js [--db NAME] [--exclude-orders 5,7-44] [--out DIR] [--unmasked]
 *
 * --db             database name (default: PG_DATABASE from backend/.env)
 * --exclude-orders order ids to treat as already deleted (test data scheduled for cleanup)
 * --out            output folder (default: backend/reports/, git-ignored). Writes
 *                  reconcile-<db>-<timestamp>.md (phone numbers masked unless --unmasked) and .csv
 *                  (full numbers — contains customer data, never commit or share it).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { Client } = require('pg');
const { getPgConfig } = require('../db/pg-env');
const { loadSnapshot, computeReconcile, renderMarkdown, renderCustomersCsv, parseIdList } = require('../../core/ledger/opening-balance');

const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : undefined;
};

(async () => {
    const cfg = getPgConfig(arg('--db') ? { database: arg('--db') } : {});
    const client = new Client({ ...cfg, application_name: 'opening-balance-reconcile (read-only)' });
    await client.connect();
    try {
        // Belt and braces: every transaction in this session defaults to read-only too
        await client.query('SET default_transaction_read_only = on');
        const snap = await loadSnapshot(client);
        if (!snap.readOnly) throw new Error('Session is not read-only; refusing to continue.');

        const exclude = parseIdList(arg('--exclude-orders'));
        const report = computeReconcile(snap, { excludeOrderIds: exclude });

        const outDir = path.resolve(arg('--out') || path.join(__dirname, '..', '..', 'reports'));
        fs.mkdirSync(outDir, { recursive: true });
        const stamp = report.generated_at.replace(/[:.]/g, '-');
        const base = path.join(outDir, `reconcile-${snap.database}-${stamp}`);
        fs.writeFileSync(`${base}.md`, renderMarkdown(report, { database: snap.database, maskNumbers: !process.argv.includes('--unmasked') }));
        fs.writeFileSync(`${base}.csv`, renderCustomersCsv(report));
        fs.writeFileSync(`${base}.json`, JSON.stringify(report, null, 2));

        const t = report.totals;
        console.log(`[reconcile] ${snap.database} (read-only): ${t.customers} customers, ${t.orders} orders, ` +
            `${t.customers_with_balance} with balance, Σ opening ${t.sum_proposed_opening}, Σ UI today ${t.sum_ui_shown}`);
        console.log(`[reconcile] flags: ${JSON.stringify(report.flag_counts)} stock: ${JSON.stringify(report.stock_flag_counts)}`);
        console.log(`[reconcile] wrote ${base}.md / .csv / .json`);
    } finally {
        await client.end();
    }
})().catch((err) => {
    console.error('[reconcile] failed:', err.message);
    process.exit(1);
});
