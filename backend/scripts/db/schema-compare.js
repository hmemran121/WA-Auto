#!/usr/bin/env node
/**
 * schema-compare.js — READ-ONLY catalog comparison of two databases on the same server.
 *
 *   node scripts/db/schema-compare.js wa_auto_prod wa_auto_test
 *
 * Compares columns (type, length/precision, nullability, default), indexes, constraint names/types
 * and functions in the public schema. CHECK constraint bodies are compared by name and type only,
 * because PostgreSQL re-deparses them differently after a dump/restore (cosmetic, not a drift).
 * Exit code 0 = identical, 2 = differences found.
 */
'use strict';

const { Client } = require('pg');
const { getPgConfig } = require('./pg-env');

const QUERIES = {
    columns: `
        SELECT table_name || '.' || column_name || ' ' || data_type
               || COALESCE('(' || character_maximum_length || ')', '')
               || COALESCE('(' || numeric_precision || ',' || numeric_scale || ')', '')
               || ' null=' || is_nullable || ' default=' || COALESCE(column_default, '') AS k
        FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name NOT LIKE 'pgmigrations%'`,
    indexes: `
        SELECT indexdef AS k FROM pg_indexes
        WHERE schemaname = 'public' AND tablename NOT LIKE 'pgmigrations%'`,
    constraints: `
        SELECT c.conrelid::regclass::text || '.' || c.conname || ' type=' || c.contype::text AS k
        FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
        WHERE n.nspname = 'public' AND c.conrelid::regclass::text NOT LIKE 'pgmigrations%'`,
    functions: `
        SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS k
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public'`,
};

const snapshot = async (database) => {
    const client = new Client(getPgConfig({ database }));
    await client.connect();
    try {
        const out = {};
        for (const [name, sql] of Object.entries(QUERIES)) {
            out[name] = new Set((await client.query(sql)).rows.map((r) => r.k));
        }
        return out;
    } finally {
        await client.end();
    }
};

const main = async () => {
    const [a, b] = process.argv.slice(2);
    if (!a || !b) {
        console.error('Usage: node scripts/db/schema-compare.js <dbA> <dbB>');
        process.exit(1);
    }
    const [sa, sb] = await Promise.all([snapshot(a), snapshot(b)]);
    let total = 0;
    for (const name of Object.keys(QUERIES)) {
        const onlyA = [...sa[name]].filter((k) => !sb[name].has(k)).sort();
        const onlyB = [...sb[name]].filter((k) => !sa[name].has(k)).sort();
        console.log(`${name}: ${sa[name].size} in ${a}, ${sb[name].size} in ${b}`);
        onlyA.forEach((k) => console.log(`  - only in ${a}: ${k}`));
        onlyB.forEach((k) => console.log(`  + only in ${b}: ${k}`));
        total += onlyA.length + onlyB.length;
    }
    console.log(total ? `${total} difference(s).` : 'No differences.');
    process.exit(total ? 2 : 0);
};

main().catch((err) => {
    console.error(err.message);
    process.exit(1);
});
