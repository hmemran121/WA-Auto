const { query, pool } = require('../core/database/db-pg');

async function fixCampaignColumns() {
    try {
        console.log('Adding delaymin and delaymax columns to PostgreSQL campaigns table...');
        await query(`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS "delaymin" INT DEFAULT 2000;`);
        await query(`ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS "delaymax" INT DEFAULT 5000;`);
        await query(`UPDATE campaigns SET "delaymin" = COALESCE(delay_min, 2000), "delaymax" = COALESCE(delay_max, 5000);`);
        console.log('✅ Added and synced delaymin & delaymax in campaigns!');
    } catch (err) {
        console.error('Error:', err.message);
    } finally {
        await pool.end();
    }
}

fixCampaignColumns();

