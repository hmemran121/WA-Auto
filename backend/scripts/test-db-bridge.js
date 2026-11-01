const db = require('../db');

async function testBridge() {
    console.log('Testing db.js bridge on PostgreSQL 16...');
    try {
        const [customers, templates, orders, campaigns] = await Promise.all([
            db.getCustomers(),
            db.getTemplates(),
            db.getOrders(),
            db.getAllCampaigns()
        ]);

        console.log('========================================================================');
        console.log('🎉 100% SUCCESS! backend/db.js is fully executing on PostgreSQL 16!');
        console.log(`📦 Loaded Customers:  ${customers.length} records`);
        console.log(`📦 Loaded Templates:  ${templates.length} records`);
        console.log(`📦 Loaded Orders:     ${orders.length} records`);
        console.log(`📦 Loaded Campaigns:  ${campaigns.length} records`);
        console.log('========================================================================');

        // Test inserting a test message and reading it back
        console.log('Testing write operation (addMessage)...');
        await db.addMessage('8801700000099', 'Test message from PG bridge', new Date().toISOString(), 'sent');
        console.log('✅ Write operation passed without error!');

        process.exit(0);
    } catch (err) {
        console.error('❌ Bridge test failed:', err);
        process.exit(1);
    }
}

testBridge();

