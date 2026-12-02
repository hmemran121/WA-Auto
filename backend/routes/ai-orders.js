/**
 * AI Brain order APIs.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { db, handleOrderPayment, io, orderService, sendOrderError, } = ctx;

    // --- AI Brain Order APIs ---
    app.get('/api/ai-brain/orders', async (req, res) => {
        try {
            const orders = await db.getOrders(req.query.number);
            res.json(orders);
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    // Staff order from the AI Brain screen: same OrderService rules as OMS (B-3; was the legacy db.addOrder)
    app.post('/api/ai-brain/orders', async (req, res) => {
        try {
            const o = req.body || {};
            let items = o.items;
            if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { items = []; } }
            const result = await orderService.createOrder({
                source: 'oms',
                customer: { number: o.customer_number, name: o.shipping_details?.name, address: o.shipping_address || o.shipping_details?.address },
                items: Array.isArray(items) ? items : [],
                deliveryCharge: o.delivery_charge,
                discount: o.discount,
                notes: o.order_notes,
                idempotencyKey: o.idempotency_key || null,
                user: req.user,
            });
            if (o.shipping_details) {
                const { address, city, email, name } = o.shipping_details;
                await db.updateCustomerIntel(result.customerNumber, { address, city, email, name, lifecycle_stage: 'customer' });
            }
            await db.recalculateCustomerLTV(result.customerNumber);
            io.emit('customer_intel_updated', { number: result.customerNumber, action: 'order_sync' });
            res.json({ success: true, id: result.order.id, order: result.order, merged: result.merged });
        } catch (e) { sendOrderError(res, e, 'AI Brain order error'); }
    });

    // Legacy alias (used to overwrite amount_paid with no ledger row); same rules as the OMS route now.
    app.patch('/api/ai-brain/orders/:id/payment', handleOrderPayment);

    // ── Finance & Expense APIs ──────────────────────────────────────────
    app.get('/api/ai-brain/expenses', async (req, res) => {
        try {
            const { from, to } = req.query;
            const expenses = await db.getExpenses(from, to);
            res.json({ success: true, expenses });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.post('/api/ai-brain/expenses', async (req, res) => {
        try {
            const result = await db.addExpense(req.body);
            io.emit('expenses_updated');
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.delete('/api/ai-brain/expenses/:id', async (req, res) => {
        try {
            await db.deleteExpense(req.params.id);
            io.emit('expenses_updated');
            res.json({ success: true });
        } catch (e) { res.status(500).json({ error: e.message }); }
    });

    app.get('/api/ai-brain/finance-overview', async (req, res) => {
        try {
            const { from, to } = req.query;
            const stats = await db.getFinanceOverview(from, to);
            res.json({ success: true, stats });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.get('/api/analytics/media-performance', async (req, res) => {
        try {
            const { startDate, endDate } = req.query;
            const stats = await db.getMediaPerformanceAnalytics(startDate, endDate);
            res.json(stats);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });

    app.get('/api/analytics/audience-performance', async (req, res) => {
        try {
            const { startDate, endDate } = req.query;
            const stats = await db.getAudiencePerformanceAnalytics(startDate, endDate);
            res.json(stats);
        } catch (e) {
            res.status(500).json({ error: e.message });
        }
    });
};
