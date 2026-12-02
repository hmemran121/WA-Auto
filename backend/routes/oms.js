/**
 * OMS (order management) APIs.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { OrderInputError, Server, SsrfError, aiService, assertSafeUrl,
        buildOrderMemo, cancelledProcesses, confirmDraft, db, http, io,
        orderService, paymentService, phoneFormatter, server, } = ctx;

    // --- OMS (Order Management System) APIs ---
    app.get('/api/oms/orders', async (req, res) => {
        try {
            const customerNumber = req.query.customer_number;
            const orders = await db.getOrders(customerNumber);
            res.json({ success: true, orders });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/oms/orders/:id', async (req, res) => {
        try {
            const order = await db.getOrderById(req.params.id);
            if (!order) return res.status(404).json({ success: false, error: 'Order not found' });
            res.json({ success: true, order });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/oms/orders/:id/payments', async (req, res) => {
        try {
            const payments = await db.getOrderPayments(req.params.id);
            res.json({ success: true, payments });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    const sendOrderError = (res, e, label) => {
        if (e instanceof OrderInputError) return res.status(e.status).json({ success: false, error: e.message, code: e.code });
        console.error(`${label}:`, e);
        return res.status(500).json({ success: false, error: e.message });
    };

    // Phase B-2: one OrderService for OMS + fish. No debt-transfer chains, no previous_due writes; a new
    // order for the same open address is added into that order. Prices come from the catalog (unit_price).
    app.post('/api/oms/orders', async (req, res) => {
        try {
            let { customer_number, customer_name, items, delivery_charge = 0, discount = 0, order_notes = '',
                shipping_address = '', address_tag = 'Home', amount_paid = 0, payment_method = 'cash', idempotency_key = null } = req.body;
            if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { items = []; } }
            if (!customer_number) return res.status(400).json({ success: false, error: 'Customer number is required.' });

            const result = await orderService.createOrder({
                source: 'oms',
                customer: { number: customer_number, name: customer_name, address: shipping_address, addressTag: address_tag },
                items: Array.isArray(items) ? items : [],
                deliveryCharge: delivery_charge,
                discount,
                downPayment: { amount: amount_paid, method: payment_method },
                notes: order_notes,
                idempotencyKey: idempotency_key,
                user: req.user,
            });
            const socket = req.app.get('socketio') || io;
            if (socket && !result.replayed) {
                socket.emit(result.merged ? 'order_status_updated' : 'order_created', result.merged ? { id: result.order.id } : result.order);
                socket.emit('intelligent_products_changed');
                socket.emit('customer_intel_updated', { number: result.customerNumber, action: 'order_sync' });
            }
            res.json({ success: true, order: result.order, merged: result.merged, replayed: result.replayed });
        } catch (e) {
            sendOrderError(res, e, 'Order Creation Error');
        }
    });

    // [AUDIT TRAIL] Fetch logs for a specific order
    app.get('/api/oms/orders/:id/predecessors', async (req, res) => {
        try {
            const predecessors = await db.getMergedPredecessorsRecursive(req.params.id);
            res.json({ success: true, predecessors });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.get('/api/oms/orders/:id/debt-chain', async (req, res) => {
        try {
            console.log(`[FINANCE] Fetching debt chain for Order #${req.params.id}`);
            const chain = await db.getDetailedDebtChain(req.params.id);
            console.log(`[FINANCE] Chain found for #${req.params.id}: ${chain.length} nodes`);
            res.json({ success: true, chain });
        } catch (err) {
            console.error(`[FINANCE] Error fetching chain for #${req.params.id}:`, err);
            res.status(500).json({ success: false, error: err.message });
        }
    });

    app.get('/api/oms/orders/:id/logs', async (req, res) => {
        try {
            const logs = await db.getOrderLogs(req.params.id);
            res.json({ success: true, logs });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.patch('/api/oms/orders/:id/status', async (req, res) => {
        try {
            const { status, tracking_id, reactivateOrderIds } = req.body;
            const { order, oldStatus, reactivated } = await orderService.changeStatus({
                orderId: req.params.id, status, trackingId: tracking_id, reactivateOrderIds, user: req.user,
            });
            io.emit('order_status_updated', { id: order.id, status, tracking_id });
            reactivated.forEach((rid) => io.emit('order_status_updated', { id: rid, status: 'pending' }));
            io.emit('intelligent_products_changed');
            if (oldStatus === 'cancelled' || status === 'cancelled' || status === 'delivered') {
                await db.recalculateCustomerLTV(order.customer_number);
                io.emit('customer_intel_updated', { number: order.customer_number, action: 'ltv_sync' });
            }
            res.json({ success: true, changes: 1, order, reactivated });
        } catch (e) {
            sendOrderError(res, e, 'Order Status Update Error');
        }
    });

    app.get('/api/oms/customers/:number/active-orders', async (req, res) => {
        try {
            const query = `
                SELECT id, status, total_amount, shipping_address, created_at 
                FROM orders 
                WHERE customer_number = ? 
                AND status IN ('pending', 'processing', 'shipped')
                ORDER BY id DESC
            `;
            db.db.all(query, [req.params.number], (err, rows) => {
                if (err) throw err;
                res.json({ success: true, orders: rows });
            });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    app.patch('/api/oms/orders/:id/verify', async (req, res) => {
        try {
            const { status } = req.body;
            const result = await db.verifyOrder(req.params.id, status);
        
            io.emit('order_verified', { id: req.params.id, verified: status });
            res.json({ success: true, ...result });
        } catch (e) {
            res.status(500).json({ success: false, error: e.message });
        }
    });

    // Phase A-8: payments go through payment-service (row locks + idempotency key, corrections need
    // ledger.adjust + reason). See core/payments/payment-service.js for the request shape.
    const handleOrderPayment = async (req, res) => {
        try {
            const outcome = await paymentService.recordOrderPayment({ orderId: req.params.id, body: req.body, user: req.user });
            if (outcome.result === 'recorded') {
                const { order, headId } = outcome;
                io.emit('order_payment_updated', { id: order.id, payment_status: order.payment_status, amount_paid: order.amount_paid });
                io.emit('order_status_updated', { id: order.id });
                if (headId) io.emit('order_status_updated', { id: headId });
                if (outcome.delivered) io.emit('customer_intel_updated', { number: outcome.customerNumber, action: 'due_sync' });
            }
            res.json({
                success: true,
                result: outcome.result,
                replayed: outcome.result === 'replayed',
                payment: outcome.payment || null,
                order: outcome.order,
                newPaid: outcome.order.amount_paid,
                headId: outcome.headId,
            });
        } catch (e) {
            if (e instanceof paymentService.PaymentError) {
                return res.status(e.status).json({ success: false, error: e.message, code: e.code });
            }
            console.error('Payment Sync & Settlement Error:', e);
            res.status(500).json({ success: false, error: 'Payment could not be recorded.' });
        }
    };

    app.patch('/api/oms/orders/:id/payment', handleOrderPayment);

    // Manifest: items / actual weights. Totals are recomputed on the server (a client total is ignored).
    app.patch('/api/oms/orders/:id/manifest', async (req, res) => {
        try {
            const { items, delivery_charge, discount, packaging_charge } = req.body;
            const result = await orderService.updateItems({
                orderId: req.params.id, items, deliveryCharge: delivery_charge, discount, packagingCharge: packaging_charge, user: req.user,
            });
            await db.recalculateCustomerLTV(result.order.customer_number);
            io.emit('order_manifest_updated', { id: result.order.id, items: result.order.items, total_amount: result.order.total_amount });
            io.emit('intelligent_products_changed');
            io.emit('customer_intel_updated', { number: result.order.customer_number, action: 'manifest_ltv_sync' });
            res.json({ success: true, order: result.order, weighed: result.weighed });
        } catch (e) {
            sendOrderError(res, e, 'Manifest Error');
        }
    });

    app.patch('/api/oms/orders/:id/meta', async (req, res) => {
        try {
            const { id } = req.params;
            const { delivery_charge, shipping_address, shipping_phone } = req.body;
        
            const result = await db.updateOrderMeta(id, { delivery_charge, shipping_address, shipping_phone });
        
            if (result.success) {
                // 🔄 Intelligence Sync: Fetch full order to trigger LTV and UI sync
                const updatedOrder = await db.getOrderById(id);
                if (updatedOrder) {
                    // [CRM SYNC] If address updated, also update customer profile
                    if (shipping_address) {
                        try {
                            const cust = await db.getCustomerByNumber(updatedOrder.customer_number);
                            if (cust) await db.updateCustomer(cust.id, { address: shipping_address });
                        } catch (err) { console.error("[OMS Sync] Customer address sync failed:", err); }
                    }

                    await db.recalculateCustomerLTV(updatedOrder.customer_number);
                    io.emit('order_manifest_updated', { 
                        id, 
                        total_amount: updatedOrder.total_amount,
                        delivery_charge: updatedOrder.delivery_charge,
                        shipping_address: updatedOrder.shipping_address
                    });
                    io.emit('customer_intel_updated', { number: updatedOrder.customer_number, action: 'meta_ltv_sync' });
                }
            }
            res.json({ success: true, ...result });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // Bangla memo from the ledger (today's total, previous due, paid, total due) — Phase B-2
    app.post('/api/oms/orders/:id/send-memo', async (req, res) => {
        try {
            const memo = await buildOrderMemo(req.params.id);
            if (!memo) return res.status(404).json({ success: false, error: 'Order not found' });
            const cleanNumber = phoneFormatter.formatNumber(memo.order.customer_number);
            if (!cleanNumber) return res.status(400).json({ success: false, error: 'Customer number missing' });
            await db.addOutgoingQueue(`${cleanNumber}@c.us`, memo.text, null, {}, {
                customer_number: cleanNumber,
                contactName: memo.order.customer_name || 'Customer',
                isSystemMemo: true
            });
            res.json({ success: true, message: 'Memo queued', memo: memo.text });
        } catch (e) {
            console.error('[OMS] Memo Error:', e);
            res.status(500).json({ success: false, error: e.message });
        }
    });

    // AI drafts (B-3): staff check / fix items, prices and delivery, then confirm -> pending (stock + ledger)
    app.post('/api/oms/orders/:id/confirm-draft', async (req, res) => {
        try {
            const { items, delivery_charge, discount, packaging_charge } = req.body || {};
            const { order } = await confirmDraft({
                orderId: req.params.id, items, deliveryCharge: delivery_charge, discount, packagingCharge: packaging_charge, user: req.user,
            });
            io.emit('order_status_updated', { id: order.id, status: order.status });
            io.emit('intelligent_products_changed');
            io.emit('customer_intel_updated', { number: order.customer_number, action: 'order_sync' });
            res.json({ success: true, order });
        } catch (e) {
            sendOrderError(res, e, 'Confirm Draft Error');
        }
    });

    app.get('/api/oms/orders/:id/memo', async (req, res) => {
        try {
            const memo = await buildOrderMemo(req.params.id);
            if (!memo) return res.status(404).json({ success: false, error: 'Order not found' });
            res.json({ success: true, memo: memo.text, previousBalance: memo.previousBalance, paid: memo.paidOnOrder, balance: memo.balanceNow, todayTotal: memo.todayTotal });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/knowledge', async (req, res) => {
        try {
            const { pinned_items, ...docData } = req.body;
            const result = await db.addKnowledgeDocument(docData);
            if (pinned_items && Array.isArray(pinned_items)) {
                await db.syncKnowledgePins(result.id, pinned_items);
            }
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.put('/api/ai-brain/knowledge/:id', async (req, res) => {
        try {
            const { pinned_items, ...docData } = req.body;
            // nullify embedding so it regenerates
            await db.updateKnowledgeDocument(req.params.id, { ...docData, embedding: null });
            if (pinned_items && Array.isArray(pinned_items)) {
                await db.syncKnowledgePins(req.params.id, pinned_items);
            }
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.delete('/api/ai-brain/knowledge/:id', async (req, res) => {
        try {
            await db.deleteKnowledgeDocument(req.params.id);
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/knowledge/tune', async (req, res) => {
        try {
            const { text } = req.body;
            if (!text) return res.status(400).json({ success: false, error: 'Text is required' });
        
            const result = await aiService.tuneKnowledge(text);
            res.json({ success: true, refined: result.finalOutput });
        } catch (e) { 
            console.error("[Server] Magic Tune Error:", e);
            res.status(500).json({ success: false, error: e.message }); 
        }
    });

    app.post('/api/ai-brain/knowledge/bulk', async (req, res) => {
        try {
            const { csvText } = req.body;
            const processId = `knowledge_bulk_${Date.now()}`;
            const bulkService = require('../knowledge-bulk-service');
        
            io.emit('process_start', { id: processId, title: 'Bulk CSV Import', total: 100 });
        
            bulkService.processCSV(csvText, (msg, type, current, total) => {
                io.emit('process_update', { id: processId, message: msg, type });
                io.emit('process_progress', { id: processId, current, total });
            }).then(count => {
                io.emit('process_end', { id: processId, status: 'completed', message: `Successfully imported ${count} documents.` });
                io.emit('knowledge_changed');
            }).catch(err => {
                io.emit('process_end', { id: processId, status: 'failed', message: `Import Failed: ${err.message}` });
            });

            res.json({ success: true, id: processId });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/knowledge/scrape', async (req, res) => {
        try {
            // A-9 (I-9): only public http(s) URLs; answered before any background work starts
            let url;
            try {
                url = await assertSafeUrl(req.body && req.body.url);
            } catch (err) {
                if (err instanceof SsrfError) return res.status(400).json({ success: false, error: err.message });
                throw err;
            }
            const processId = `knowledge_scrape_${Date.now()}`;
            const bulkService = require('../knowledge-bulk-service');
        
            io.emit('process_start', { id: processId, title: 'Site Intelligent Scrape', total: 100 });
        
            bulkService.scrapeWebsiteToKnowledge(url, processId, (msg, type, current, total) => {
                io.emit('process_update', { id: processId, message: msg, type });
                io.emit('process_progress', { id: processId, current, total });
            }).then(count => {
                io.emit('process_end', { id: processId, status: 'completed', message: `Successfully ingested ${count} nodes from ${url}.` });
                io.emit('knowledge_changed');
            }).catch(err => {
                io.emit('process_end', { id: processId, status: 'failed', message: `Scrape Failed: ${err.message}` });
            });

            res.json({ success: true, id: processId });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/sync', async (req, res) => {
        try {
            const processId = `ai_brain_sync_${Date.now()}`;

            // Initial process state
            cancelledProcesses.delete(processId);

            // Emit start event
            io.emit('process_start', {
                id: processId,
                title: 'AI Brain Hub Sync',
                total: 50 // Default max pages estimate
            });

            // Trigger crawler in background with processId
            require('../crawler-service').runBackgroundCrawl(processId);

            res.json({ success: true, message: "Sync process started in the background.", id: processId });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/vectors/sync-products', async (req, res) => {
        try {
            const vs = require('../vector-service');

            // 🔒 STRICT GUARD: Reject if a sync is already running
            if (vs.isSyncing) {
                console.warn('[Server] ⚠️ [GUARD] Product vector sync already in progress. Rejecting duplicate request.');
                return res.status(409).json({ success: false, error: 'A vector sync is already in progress. Please wait.' });
            }

            const processId = `vector_sync_products_${Date.now()}`;
            cancelledProcesses.delete(processId);

            // Log who triggered this (IP + timestamp for traceability)
            console.log(`[Server] 🚨 Product Vector Sync TRIGGERED at ${new Date().toISOString()} from IP: ${req.ip}`);

            io.emit('process_start', { id: processId, title: 'Product Vector Sync', total: 100 });
            vs.syncProductsEmbeddings((msg, type) => {
                io.emit('process_update', { id: processId, message: msg, type });
            }).then(updated => {
                io.emit('process_end', { id: processId, status: 'completed', message: `Sync Complete: ${updated} products vectorized.` });
                io.emit('intelligent_products_changed');
            }).catch(err => {
                io.emit('process_end', { id: processId, status: 'failed', message: `Sync Failed: ${err.message}` });
            });
            res.json({ success: true, id: processId });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/vectors/sync-profile', async (req, res) => {
        try {
            const processId = `vector_sync_profile_${Date.now()}`;
            cancelledProcesses.delete(processId);
            io.emit('process_start', { id: processId, title: 'Profile Vector Sync', total: 1 });
            const vs = require('../vector-service');
            vs.syncProfileEmbedding((msg, type) => {
                io.emit('process_update', { id: processId, message: msg, type });
            }).then(updated => {
                io.emit('process_end', { id: processId, status: 'completed', message: `Profile Vectorized Successfully.` });
            }).catch(err => {
                io.emit('process_end', { id: processId, status: 'failed', message: `Profile Sync Failed: ${err.message}` });
            });
            res.json({ success: true, id: processId });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/vectors/sync-knowledge', async (req, res) => {
        try {
            const processId = `vector_sync_knowledge_${Date.now()}`;
            cancelledProcesses.delete(processId);
            io.emit('process_start', { id: processId, title: 'Knowledge Vector Sync', total: 10 });
            const vs = require('../vector-service');
            vs.syncKnowledgeEmbeddings((msg, type) => {
                io.emit('process_update', { id: processId, message: msg, type });
            }).then(updated => {
                io.emit('process_end', { id: processId, status: 'completed', message: `Knowledge Sync Complete: ${updated} fragments.` });
            }).catch(err => {
                io.emit('process_end', { id: processId, status: 'failed', message: `Knowledge Sync Failed: ${err.message}` });
            });
            res.json({ success: true, id: processId });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // Alias for global sync (backward compatibility)
    app.post('/api/ai-brain/vectors/sync', async (req, res) => {
        res.redirect(307, '/api/ai-brain/vectors/sync-products');
    });
    return { handleOrderPayment, sendOrderError };
};
