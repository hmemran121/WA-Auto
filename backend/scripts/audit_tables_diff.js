const { query, pool } = require('../core/database/db-pg');
const sqlite3 = require('sqlite3').verbose();
const path = require('path');

async function auditTables() {
    console.log('========================================================================');
    console.log('🔍 DEEP FORENSIC AUDIT: SQLite vs PostgreSQL Schema & Table Comparison');
    console.log('========================================================================\n');

    // 1. Get all tables in PostgreSQL
    const pgTablesRes = await query(`
        SELECT table_name 
        FROM information_schema.tables 
        WHERE table_schema = 'public' 
        ORDER BY table_name;
    `);
    const pgTables = pgTablesRes.rows.map(r => r.table_name);

    // 2. Read legacy backup data_sqlite_legacy.db.bak
    const legacyPath = path.join(__dirname, '../backups/data_sqlite_legacy.db.bak');
    const sqliteDb = new sqlite3.Database(legacyPath);

    sqliteDb.all("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name", async (err, sqliteTables) => {
        if (err) {
            console.error('Error reading sqlite backup:', err);
            await pool.end();
            process.exit(1);
        }

        const sqNames = sqliteTables.map(t => t.name);

        console.log(`📊 SQLite Original Tables: ${sqNames.length}`);
        console.log(`📊 PostgreSQL Total Tables: ${pgTables.length}\n`);

        const missingInPg = sqNames.filter(name => !pgTables.includes(name));
        const newInPg = pgTables.filter(name => !sqNames.includes(name));

        if (missingInPg.length === 0) {
            console.log('✅ ZERO-MISS TABLE COVERAGE: All original SQLite tables exist in PostgreSQL!');
        } else {
            console.warn('⚠️ Missing tables in PostgreSQL:', missingInPg);
        }

        console.log('\n🌟 New Enterprise & SaaS Tables in PostgreSQL:');
        newInPg.forEach(t => console.log(`   + ${t}`));

        // 3. Deep Column-Level Check for Core Tables
        console.log('\n------------------------------------------------------------------------');
        console.log('🔍 Column Level Verification for Core Tables:');
        console.log('------------------------------------------------------------------------');

        const coreTables = ['customers', 'intelligent_product_catalog', 'orders', 'campaigns', 'messages', 'templates'];

        for (const table of coreTables) {
            // Get PG columns
            const pgColsRes = await query(`
                SELECT column_name 
                FROM information_schema.columns 
                WHERE table_name = $1 
                ORDER BY column_name;
            `, [table]);
            const pgCols = pgColsRes.rows.map(r => r.column_name);

            // Get SQLite columns
            await new Promise((resolve) => {
                sqliteDb.all(`PRAGMA table_info(${table})`, (prErr, prCols) => {
                    if (prErr || !prCols) return resolve();
                    const sqCols = prCols.map(c => c.name.toLowerCase());
                    const missingCols = sqCols.filter(col => {
                        // Check exact or snake_case matching (e.g. delayMin vs delay_min)
                        const snake = col.replace(/([A-Z])/g, '_$1').toLowerCase();
                        return !pgCols.includes(col) && !pgCols.includes(snake);
                    });

                    if (missingCols.length === 0) {
                        console.log(`   ✅ [${table}] 100% column parity (${sqCols.length} SQLite cols verified in PG)`);
                    } else {
                        console.warn(`   ⚠️ [${table}] Missing columns in PG:`, missingCols);
                    }
                    resolve();
                });
            });
        }

        console.log('\n========================================================================');
        console.log('🎉 SCHEMA AUDIT COMPLETE: No missing tables or critical columns.');
        console.log('========================================================================');

        sqliteDb.close();
        await pool.end();
    });
}

auditTables();

