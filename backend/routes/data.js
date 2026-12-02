/**
 * Customers, messages, settings and de-duplication APIs.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { chatActions, db, emitToChat, getLedgerDueMap, io, } = ctx;

    // --- Database APIs (No changes needed) ---
    app.get(['/api/customers', '/customers'], async (req, res) => { 
        try { 
            const customers = await db.getCustomers();
            // For performance, we'll only augment if specifically requested or keep it lightweight
            // But for OMS search, accuracy is key.
            const orders = await db.getOrders(); // Get all orders to calculate balances
        
            // B-1b: once the ledger is live it is the only source of what a customer owes
            const ledgerDue = await getLedgerDueMap();
            const augmented = customers.map(cust => {
                if (ledgerDue) return { ...cust, previous_due: ledgerDue.get(cust.number) || 0 };
                const customerOrders = (orders || []).filter(o => o.customer_number === cust.number && !['cancelled', 'delivered', 'merged'].includes(o.status));
                const latestOrder = customerOrders.length > 0 ? customerOrders[0] : null;
            
                let activeOrdersBalance = 0;
                if (latestOrder) {
                    const total = parseFloat(latestOrder.total_amount?.toString().replace(/[^0-9.]/g, '')) || 0;
                    const paid = parseFloat(latestOrder.amount_paid) || 0;
                    activeOrdersBalance = Math.max(0, total - paid);
                }

                return {
                    ...cust,
                    previous_due: (parseFloat(cust.previous_due) || 0) + activeOrdersBalance
                };
            });

            res.json(augmented); 
        } catch (e) { 
            res.status(500).json({ error: e.message }); 
        } 
    });
    app.post(['/api/customers', '/customers'], async (req, res) => {
        try {
            const result = await db.addCustomer({
                name: req.body.name,
                number: req.body.number,
                email: req.body.email,
                address: req.body.address,
                city: req.body.city,
                companyName: req.body.companyName,
                lastPurchase: req.body.lastPurchase
            });
            res.json({ success: true, id: result.id });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
    app.get(['/api/messages', '/messages'], async (req, res) => {
        try {
            if (req.query.paginated === 'true') {
                const result = await db.getMessagesPaginated({
                    page: parseInt(req.query.page) || 1,
                    limit: parseInt(req.query.limit) || 50,
                    status: req.query.status,
                    dateFrom: req.query.dateFrom,
                    dateTo: req.query.dateTo,
                    search: req.query.search,
                    campaignId: req.query.campaignId,
                    templateId: req.query.templateId,
                    mediaType: req.query.mediaType
                });
                res.json(result);
            } else {
                res.json(await db.getMessages());
            }
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.post('/api/messages/bulk-delete', async (req, res, next) => {
        // { whatsappIds } = delete on WhatsApp (Smart Bulk Delete, handled below). This handler used to
        // answer 400 for that body, so the WhatsApp bulk delete never ran.
        if (Array.isArray(req.body && req.body.whatsappIds)) return next();
        const { messageIds } = req.body || {};
        if (!messageIds || !Array.isArray(messageIds)) return res.status(400).json({ error: 'Message IDs required' });
        try {
            // Dashboard log only (not WhatsApp); a copy of every removed row is kept for audit
            const removed = await chatActions.archiveDeleteByIds(messageIds, { userId: req.user?.userId });
            emitToChat(io, 'messages_deleted', { ids: removed.map((r) => r.message_id) });
            res.json({ success: true, deleted: removed.length });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Update Customer
    app.put(['/api/customers', '/customers'], async (req, res) => {
        const { id, name, number, email, address, city, companyName, lastPurchase } = req.body;
        if (!id) return res.status(400).json({ error: 'ID is required' });
        try {
            await db.updateCustomer(id, { name, number, email, address, city, companyName, lastPurchase });
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Update Customer Tags
    app.put('/api/contacts/:id/tags', async (req, res) => {
        try {
            await db.updateCustomerTags(req.params.id, req.body.tags);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // Update Customer Score
    app.put('/api/contacts/:id/score', async (req, res) => {
        try {
            await db.updateCustomerScore(req.params.id, req.body.score);
            res.json({ success: true });
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    // --- De-duplication APIs ---
    app.get('/api/contacts/duplicates', async (req, res) => {
        try {
            const duplicates = await db.getDuplicates();
            res.json(duplicates);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/contacts/merge', async (req, res) => {
        const { primaryId, duplicateIds } = req.body;
        if (!primaryId || !duplicateIds || !Array.isArray(duplicateIds)) {
            return res.status(400).json({ error: 'Primary ID and Duplicate IDs array are required' });
        }
        try {
            await db.mergeContacts(primaryId, duplicateIds);
            res.json({ success: true });
        } catch (err) {
            console.error('Merge Error:', err);
            res.status(500).json({ error: err.message });
        }
    });
};
