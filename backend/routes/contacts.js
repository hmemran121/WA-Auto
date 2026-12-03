/**
 * Group and contact management.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const segments = require('../core/repositories/segments');
// A rule-based group gets its members from its rules; adding people by hand would silently do nothing.
const RULE_GROUP_MSG = 'This group gets its members from its rules. Change the rules instead of adding people by hand.';
const isRuleGroup = async (id) => !!(id && (await segments.rulesOf(parseInt(id, 10))));

module.exports = function register(app, ctx) {
    const { db, getFinancialDNA, getFinancialTimeline, getLedgerDueMap, } = ctx;

    // --- Group & Contact Management ---
    app.get('/api/groups', async (req, res) => {
        try {
            const groups = await db.getGroups();
            // Add contact count for each group
            const groupsWithCount = await Promise.all(groups.map(async (g) => {
                const contacts = await db.getContactsByGroup(g.id);
                return { ...g, contactCount: contacts.length };
            }));
            res.json(groupsWithCount);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/groups', async (req, res) => {
        const { name, description } = req.body;
        try {
            const result = await db.addGroup(name, description);
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.delete('/api/groups/:id', async (req, res) => {
        try {
            await db.deleteGroup(req.params.id);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/groups/:id/contacts', async (req, res) => {
        try {
            const contacts = await db.getContactsByGroup(req.params.id);
            res.json(contacts);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/groups/:id/contacts/sync', async (req, res) => {
        const { contactIds } = req.body;
        try {
            if (await isRuleGroup(req.params.id)) return res.status(400).json({ success: false, error: RULE_GROUP_MSG });
            await db.syncGroupContacts(req.params.id, contactIds);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/groups/:id/contacts/bulk-add', async (req, res) => {
        const { contactIds } = req.body;
        try {
            if (await isRuleGroup(req.params.id)) return res.status(400).json({ success: false, error: RULE_GROUP_MSG });
            for (const contactId of contactIds) {
                await db.addContactToGroup(contactId, req.params.id);
            }
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    // Remove a contact from a specific group
    // Query param: ?mode=group_only  → remove from group only (contact stays in system)
    // Query param: ?mode=full_delete → permanently delete the contact from the entire system
    app.delete('/api/groups/:groupId/contacts/:contactId', async (req, res) => {
        const { groupId, contactId } = req.params;
        const mode = req.query.mode || 'group_only';
        if (!['group_only', 'full_delete'].includes(mode)) {
            return res.status(400).json({ error: 'mode must be group_only or full_delete' });
        }
        try {
            if (mode === 'full_delete') {
                await db.deleteCustomer(contactId);
            } else {
                await db.removeContactFromGroup(contactId, groupId);
            }
            res.json({ success: true, mode });
        } catch (err) {
            console.error('[Hub] Remove contact from group error:', err.message);
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/contacts/bulk', async (req, res) => {
        const { contacts, groupId } = req.body;
        try {
            if (await isRuleGroup(groupId)) return res.status(400).json({ success: false, error: RULE_GROUP_MSG });
            const results = await db.bulkAddContactsWithGroup(contacts, groupId);
            res.json({ success: true, count: results.length });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/contacts/stats', async (req, res) => {
        try {
            const stats = await db.getContactStats();
            res.json(stats);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/contacts/profile/:number', async (req, res) => {
        try {
            const number = req.params.number;
            const contact = await db.getCustomerByNumber(number);
            if (!contact) return res.status(404).json({ error: 'Contact not found' });
        
            const contactHistory = await db.getContactHistory(contact.id);
            const orders = await db.getOrders(number);
            const financialDNA = await getFinancialDNA(number);
            const financialLedger = await getFinancialTimeline(number);
        
            // Dynamic Balance Calculation: Take only the LATEST active order's balance to avoid double-counting
            const activeOrders = (orders || []).filter(o => !['cancelled', 'delivered', 'merged'].includes(o.status));
            const latestOrder = activeOrders.length > 0 ? activeOrders[0] : null;
        
            let activeOrdersBalance = 0;
            if (latestOrder) {
                const total = parseFloat(latestOrder.total_amount?.toString().replace(/[^0-9.]/g, '')) || 0;
                const paid = parseFloat(latestOrder.amount_paid) || 0;
                activeOrdersBalance = Math.max(0, total - paid);
            }

            // Augment contact with real-time active balance (B-1b: the ledger, once live)
            const ledgerDue = await getLedgerDueMap([contact.number]);
            contact.previous_due = ledgerDue
                ? (ledgerDue.get(contact.number) || 0)
                : (parseFloat(contact.previous_due) || 0) + activeOrdersBalance;
        
            if (contact) {
                contact.phone = contact.number; // Compatibility for frontend
            }
        
            res.json({
                success: true,
                contact,
                history: contactHistory.history, // Extract only the history array
                orders,
                financialDNA,
                financialLedger
            });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/contacts/financial-dna/:number', async (req, res) => {
        try {
            const dna = await getFinancialDNA(req.params.number);
            res.json({ success: true, dna });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/contacts/financial-ledger/:number', async (req, res) => {
        try {
            const ledger = await getFinancialTimeline(req.params.number);
            res.json({ success: true, ledger });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.post('/api/contacts/:number/addresses', async (req, res) => {
        try {
            const { action, addressData } = req.body;
            const result = await db.manageSavedAddress(req.params.number, action, addressData);
            res.json(result);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.put('/api/contacts/:id/tags', async (req, res) => {
        try {
            const { tags } = req.body;
            await db.updateCustomerTags(req.params.id, tags);
            res.json({ success: true });
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/contacts/:id/history', async (req, res) => {
        try {
            const history = await db.getContactHistory(req.params.id);
            res.json(history);
        } catch (err) {
            res.status(500).json({ error: err.message });
        }
    });

    app.get('/api/contacts/history-by-phone/:phone', async (req, res) => {
        try {
            const history = await db.getContactHistoryByPhone(req.params.phone);
            res.json(history);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
};
