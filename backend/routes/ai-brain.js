/**
 * AI Brain: knowledge, catalog, categories, crawler, finance, procurement.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { SsrfError, assertSafeUrlShape, db, http, io, vectorService, } = ctx;

    // --- AI Brain APIs ---
    app.get('/api/ai-brain/profile', async (req, res) => {
        try { res.json({ success: true, profile: await db.getBusinessProfile() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/profile', async (req, res) => {
        try {
            // A-9: the crawler fetches main_website_url; reject non-http(s) / credentialed / internal targets early
            const site = req.body && req.body.main_website_url;
            if (typeof site === 'string' && site.trim()) {
                try { assertSafeUrlShape(site); } catch (err) {
                    if (err instanceof SsrfError) return res.status(400).json({ success: false, error: `Website URL: ${err.message}` });
                    throw err;
                }
            }
            await db.saveBusinessProfile(req.body);
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/products', async (req, res) => {
        try {
            const options = {
                search: req.query.search,
                limit: parseInt(req.query.limit) || 50,
                offset: parseInt(req.query.offset) || 0
            };
            const page = Math.floor(options.offset / options.limit) + 1;
            const products = await db.getAIProducts(options);
            const total = await db.countAIProducts({ search: options.search });
            const pendingTotal = await db.countAIProductsPendingVector();

            res.json({
                success: true,
                products,
                pagination: {
                    total,
                    pendingTotal,
                    page,
                    limit: options.limit,
                    totalPages: Math.ceil(total / options.limit)
                }
            });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // The OMS badge asks for this every 30 s: only the number, never the product list
    app.get('/api/ai-brain/products/back-order-count', async (req, res) => {
        try { res.json({ success: true, count: await db.countBackOrders() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // Other names customers use for a product ("ইলিশ, ilish"): AI order drafts match them too
    const saveProductAliases = async (productId, aliases) => {
        if (!(await require('../core/database/schema-cache').hasColumn('intelligent_product_catalog', 'aliases'))) return;
        const list = (Array.isArray(aliases) ? aliases : String(aliases || '').split(','))
            .map((a) => String(a || '').trim().slice(0, 80)).filter(Boolean).slice(0, 20);
        await require('../core/database/db-pg').query('UPDATE intelligent_product_catalog SET aliases = $2::text[] WHERE id = $1', [productId, [...new Set(list)]]);
    };

    app.post('/api/ai-brain/products', async (req, res) => {
        try {
            const { aliases, ...body } = req.body || {};
            const result = await db.addAIProduct({ ...body, source: 'manual', manual_override: 1 });
            if (aliases !== undefined && result && result.id) await saveProductAliases(result.id, aliases);
            io.emit('intelligent_products_changed');
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.put('/api/ai-brain/products/:id', async (req, res) => {
        try {
            const { category_id, aliases, ...rest } = req.body;
            const productId = req.params.id;

            // 1. Update Database
            await db.updateAIProduct(productId, { ...rest, category_id, manual_override: 1, embedding: null });
            if (aliases !== undefined) await saveProductAliases(productId, aliases);
        
            // 2. Trigger Real-time AI Vector Re-indexing (Fire and forget or wait depending on UX)
            // We trigger it without blocking the response for maximum speed, 
            // but it runs in the background to ensure AI memory is fresh.
            vectorService.reindexProduct(productId).then(success => {
                if (success) {
                    io.emit('intelligent_products_changed'); // Notify UI that vector is ready
                    console.log(`[Hub] Real-time Vector Sync Complete for ${productId}`);
                }
            });

            io.emit('intelligent_products_changed');
            res.json({ success: true, message: 'Intelligence record updated and re-indexing triggered.' });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.patch('/api/ai-brain/products/:id/stock', async (req, res) => {
        try {
            const { stock_quantity, variants } = req.body;
            const productId = req.params.id;
        
            // Use the existing db.updateAIProduct to update ONLY stock-related fields
            await db.updateAIProduct(productId, { stock_quantity, variants });
        
            io.emit('intelligent_products_changed');
            res.json({ success: true, message: 'Stock updated successfully.' });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.delete('/api/ai-brain/products/:id', async (req, res) => {
        try {
            await db.deleteAIProduct(req.params.id);
            io.emit('intelligent_products_changed');
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/products/bulk-delete', async (req, res) => {
        try {
            const { ids, selectionMode, filter } = req.body;
        
            if (selectionMode === 'filter') {
                await db.bulkDeleteAIProductsByFilter(filter || {});
            } else {
                if (!ids || !Array.isArray(ids)) return res.status(400).json({ success: false, error: 'IDs array required' });
                await db.bulkDeleteAIProductsByFilter(ids ? { ids } : {}); // Fallback or handle specifically
                // WAIT, bulkDeleteAIProducts exists for IDs. Let's fix this logic.
                await db.bulkDeleteAIProducts(ids);
            }
        
            io.emit('intelligent_products_changed');
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // ── Smart Finance & Procurement APIs ──────────────────────────────────────────

    app.get('/api/ai-brain/procurements', async (req, res) => {
        try { 
            const batchId = req.query.batch_id;
            const procurements = await db.getProcurements(batchId);
            let expenses = [];
        
            if (batchId) {
                expenses = await db.getBatchExpenses(batchId);
            }
        
            res.json({ success: true, procurements, expenses }); 
        }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/procurement-batches', async (req, res) => {
        try { res.json({ success: true, batches: await db.getProcurementBatches() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/procurements', async (req, res) => {
        try {
            const result = await db.addProcurement(req.body);
            io.emit('intelligent_products_changed'); // Procurement updates stock
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/procurements/batch', async (req, res) => {
        try {
            const result = await db.addProcurementsBatch(req.body);
            io.emit('intelligent_products_changed'); // Notify UI to refresh stock levels
            res.json({ success: true, count: result.count });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/procurements/last-price', async (req, res) => {
        try {
            const { product_id, variant_name } = req.query;
            const price = await db.getLastPurchasePrice(product_id, variant_name || null);
            res.json({ success: true, price });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/expenses', async (req, res) => {
        try { res.json({ success: true, expenses: await db.getExpenses() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/expenses', async (req, res) => {
        try {
            const result = await db.addExpense(req.body);
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.delete('/api/ai-brain/expenses/:id', async (req, res) => {
        try {
            await db.deleteExpense(req.params.id);
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/finance/overview', async (req, res) => {
        try { res.json({ success: true, overview: await db.getFinanceOverview() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    // ── Supplier Management & Ledger ───────────────────────────────────────────────────

    app.get('/api/ai-brain/suppliers', async (req, res) => {
        try { res.json({ success: true, suppliers: await db.getSuppliers() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/suppliers', async (req, res) => {
        try {
            const result = await db.addSupplier(req.body);
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/suppliers/:id/ledger', async (req, res) => {
        try { res.json({ success: true, ledger: await db.getSupplierLedger(req.params.id) }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/suppliers/:id/batches', async (req, res) => {
        try { res.json({ success: true, batches: await db.getSupplierBatches(req.params.id) }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/suppliers/payment', async (req, res) => {
        try {
            const result = await db.addSupplierPayment(req.body);
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/categories', async (req, res) => {
        try { res.json({ success: true, categories: await db.getCategories() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.post('/api/ai-brain/categories', async (req, res) => {
        try {
            const result = await db.addCategory(req.body);
            io.emit('intelligent_products_changed'); // Categories affect products
            res.json({ success: true, id: result.id });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.put('/api/ai-brain/categories/:id', async (req, res) => {
        try {
            await db.updateCategory(req.params.id, req.body);
            io.emit('intelligent_products_changed');
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.delete('/api/ai-brain/categories/:id', async (req, res) => {
        try {
            await db.deleteCategory(req.params.id);
            io.emit('intelligent_products_changed');
            res.json({ success: true });
        } catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });

    app.get('/api/ai-brain/knowledge', async (req, res) => {
        try { res.json({ success: true, documents: await db.getKnowledgeDocuments() }); }
        catch (e) { res.status(500).json({ success: false, error: e.message }); }
    });
};
