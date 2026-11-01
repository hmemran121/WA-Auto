/**
 * Quick PostgreSQL Database Inspector
 * Lists all tables, column counts, and live row counts
 */
const { query, pool } = require('../core/database/db-pg');

const inspect = async () => {
    try {
        console.log('========================================================================');
        console.log('🐘 PostgreSQL 16 [wa_auto_prod] Database Table Status');
        console.log('========================================================================\n');

        const tablesRes = await query(`
            SELECT table_name 
            FROM information_schema.tables 
            WHERE table_schema = 'public' 
            ORDER BY table_name;
        `);

        console.log(`Found ${tablesRes.rows.length} total tables in PostgreSQL.\n`);

        const tableStats = [];

        for (const row of tablesRes.rows) {
            const tableName = row.table_name;
            const countRes = await query(`SELECT COUNT(*) as cnt FROM "${tableName}"`);
            const rowCount = parseInt(countRes.rows[0].cnt, 10);

            tableStats.push({
                'Table Name': tableName,
                'Row Count': rowCount,
                'Status': rowCount > 0 ? '🟢 Active Data' : '⚪ Empty'
            });
        }

        console.table(tableStats);

        console.log('\n========================================================================');
        console.log('💡 To inspect row data of a specific table, run:');
        console.log('   node backend/scripts/inspect-pg.js <table_name> (e.g. node backend/scripts/inspect-pg.js customers)');
        console.log('========================================================================');

        // If table argument provided, show top 5 rows
        const targetTable = process.argv[2];
        if (targetTable) {
            console.log(`\n🔍 First 5 records from [${targetTable}]:`);
            const sampleRes = await query(`SELECT * FROM "${targetTable}" LIMIT 5`);
            console.dir(sampleRes.rows, { depth: null, colors: true });
        }

    } catch (err) {
        console.error('Inspection error:', err.message);
    } finally {
        await pool.end();
    }
};

inspect();

