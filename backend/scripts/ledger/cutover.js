#!/usr/bin/env node
/**
 * One-time ledger cutover (Phase B-1b). DRY RUN unless --apply: everything runs in one transaction
 * that is rolled back, and the summary shows what would happen.
 *
 *   node scripts/ledger/cutover.js --db wa_auto_prod \
 *       [--delete-orders 5,7-44] [--zero-due-for 8801...,8801...] [--apply]
 *
 * --db is required (no default), so the target is always explicit.
 * Stop the hub and the WhatsApp worker first, and take a backup (docs/REMEDIATION_HANDOFF.md §4).
 */
'use strict';

const { Client } = require('pg');
const { getPgConfig } = require('../db/pg-env');
const { performCutover } = require('../../core/ledger/cutover');
const { parseIdList } = require('../../core/ledger/opening-balance');

const arg = (name) => {
    const i = process.argv.indexOf(name);
    return i > -1 ? process.argv[i + 1] : undefined;
};

(async () => {
    const db = arg('--db');
    if (!db) throw new Error('--db is required');
    const apply = process.argv.includes('--apply');
    const client = new Client({ ...getPgConfig({ database: db }), application_name: 'ledger-cutover' });
    await client.connect();
    try {
        await client.query('BEGIN ISOLATION LEVEL SERIALIZABLE');
        await client.query("SET LOCAL lock_timeout = '10s'");
        const { summary } = await performCutover(client, {
            deleteOrderIds: [...parseIdList(arg('--delete-orders'))],
            zeroDueFor: String(arg('--zero-due-for') || '').split(',').map((s) => s.trim()).filter(Boolean),
            log: (m) => console.log(`[cutover] ${m}`),
        });
        if (apply) {
            await client.query('COMMIT');
            console.log(`[cutover] APPLIED on ${db}:`, JSON.stringify(summary));
        } else {
            await client.query('ROLLBACK');
            console.log(`[cutover] DRY RUN on ${db} (rolled back, nothing changed):`, JSON.stringify(summary));
        }
    } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
    } finally {
        await client.end();
    }
})().catch((err) => {
    console.error('[cutover] failed:', err.message);
    process.exit(1);
});
