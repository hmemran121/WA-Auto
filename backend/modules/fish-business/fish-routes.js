const express = require('express');
const router = express.Router();
const { query } = require('../../core/database/db-pg');
const fishService = require('./fish-service');
const orderService = require('../../core/orders/order-service');
const { OrderInputError } = require('../../core/orders/order-items');
const { buildOrderMemo } = require('../../core/orders/memo');
const phoneFormatter = require('../../utils/phoneFormatter');
const { checkDiscountAllowed } = require('../../core/auth/permissions');

// Authentication + permissions are enforced by the global access gate (core/auth/access-gate.js)
// before this router runs. (Removed: a fallback that treated a missing or INVALID token as
// Platform SuperAdmin — audit finding C-5.)
const requireUser = (req, res, next) => (req.user ? next() : res.status(401).json({ success: false, error: 'Authentication required' }));
router.use(requireUser);

/**
 * GET /api/v1/fish/catalog
 * Get real fish products from intelligent_product_catalog
 */
router.get('/catalog', async (req, res) => {
    try {
        const catalog = await fishService.getFishCatalog(req.tenantId);
        res.json({
            success: true,
            data: { catalog }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/catalog/add
 * Add new fish product directly into intelligent_product_catalog
 */
router.post('/catalog/add', async (req, res) => {
    try {
        const { name, price, stockQuantity, imageUrl } = req.body;
        if (!name) {
            return res.status(400).json({ success: false, error: 'Product name is required' });
        }

        const product = await fishService.addFishProduct({
            name,
            price: price || '500',
            stockQuantity: stockQuantity || 10,
            imageUrl: imageUrl || null,
            tenantId: req.tenantId
        });

        res.json({
            success: true,
            message: 'Fish product added to catalog successfully',
            data: { product }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * DELETE /api/v1/fish/catalog/:id
 * Remove fish product from catalog
 */
router.delete('/catalog/:id', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        await fishService.deleteFishProduct(id, req.tenantId);
        res.json({
            success: true,
            message: 'Fish product removed from catalog'
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * PUT /api/v1/fish/catalog/rates
 * Quick bulk update of today's fish market rates
 */
router.put('/catalog/rates', async (req, res) => {
    try {
        const { rates } = req.body;
        if (!Array.isArray(rates)) {
            return res.status(400).json({ success: false, error: 'Rates array is required [{ id, price, sizes: [{ name, price }] }]' });
        }

        await fishService.updateCatalogRates(rates, req.tenantId);
        res.json({
            success: true,
            message: 'Fish market rates updated successfully in catalog'
        });
    } catch (err) {
        res.status(err.status || 500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/calculate
 * Calculate single fish item (Backward compatible)
 */
router.post('/calculate', (req, res) => {
    try {
        const { grossWeightKg, pricePerKg, cutStyle, iceBoxFee, deliveryCharge, discount } = req.body;
        const result = fishService.calculateFishOrder({
            grossWeightKg,
            pricePerKg,
            cutStyle,
            iceBoxFee,
            deliveryCharge,
            discount
        });

        res.json({ success: true, data: result });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/calculate-hybrid
 * Adaptive multi-item calculation with cutting, pricing basis & transparent/simple memo
 */
router.post('/calculate-hybrid', (req, res) => {
    try {
        const { items, packagingCharge, deliveryCharge, discount, previousDue, amountPaid } = req.body;
        const calculation = fishService.calculateHybridOrder({
            items,
            packagingCharge,
            deliveryCharge,
            discount,
            previousDue,
            amountPaid
        });

        res.json({ success: true, data: { calculation } });
    } catch (err) {
        res.status(400).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/rate-sheet/generate
 * Generate anti-ban protected Spintax WhatsApp broadcast template
 */
router.post('/rate-sheet/generate', async (req, res) => {
    try {
        const { items, dateStr, customNote } = req.body;
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, error: 'Items array is required' });
        }

        const businessName = await fishService.getBusinessName();
        const template = fishService.generateDailyRateSpintax(items, dateStr, customNote, businessName);
        res.json({
            success: true,
            data: { template, businessName }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/rate-sheet/save-template
 * 1-Click Save as Campaign Broadcast Template
 */
router.post('/rate-sheet/save-template', async (req, res) => {
    try {
        const { title, content } = req.body;
        if (!content) {
            return res.status(400).json({ success: false, error: 'Template content is required' });
        }

        const template = await fishService.saveRateSheetTemplate({
            tenantId: req.tenantId,
            title,
            content
        });

        res.json({
            success: true,
            message: 'Template saved into campaign scheduler successfully',
            data: { template }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/v1/fish/customers/search
 * Autocomplete customers from customers table
 */
router.get('/customers/search', async (req, res) => {
    try {
        const q = req.query.q || '';
        const customers = await fishService.searchCustomers(q, req.tenantId);
        res.json({
            success: true,
            data: { customers }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/orders/create
 * Direct OMS Bridge: Create a real order in orders table + generate memo
 */
router.post('/orders/create', async (req, res) => {
    // Phase B-2: fish orders go through the same OrderService as OMS orders.
    //  - prices from the catalog (unit_price) when the item has a productId; staff overrides need order.discount
    //  - stock taken by GROSS weight now; actual weight at /manifest
    //  - `previousDue` from the client is ignored: the previous due comes from the ledger
    //  - `amountPaid` is a real payment row
    try {
        const {
            customerNumber,
            customerName = 'সম্মানিত ক্রেতা',
            shippingAddress = '',
            items = [],
            packagingCharge = 0,
            deliveryCharge = 0,
            discount = 0,
            amountPaid = 0,
            paymentMethod = 'cash',
            orderNotes = '',
            idempotencyKey = null,
            sendWhatsApp = false
        } = req.body;

        if (!customerNumber) {
            return res.status(400).json({ success: false, error: 'Customer phone number is required' });
        }
        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one item is required' });
        }

        const result = await orderService.createOrder({
            source: 'fish',
            customer: { number: customerNumber, name: customerName, address: shippingAddress },
            items,
            packagingCharge,
            deliveryCharge,
            discount,
            downPayment: { amount: amountPaid, method: paymentMethod },
            notes: `[মাছের অর্ডার] ${orderNotes || ''}`.trim(),
            idempotencyKey,
            user: req.user,
        });

        const memo = await buildOrderMemo(result.order.id);
        const order = result.order;
        // Backward-compatible summary for the fish UI, now from the ledger
        const calculation = {
            items: memo ? JSON.parse(JSON.stringify(order.items)) : [],
            subtotal: memo ? memo.subtotal : 0,
            packagingCharge: Number(order.packaging_charge) || 0,
            deliveryCharge: Number(order.delivery_charge) || 0,
            discount: Number(order.discount) || 0,
            previousDue: memo ? memo.previousBalance : 0,
            currentOrderTotal: memo ? memo.todayTotal : Number(order.total_amount),
            grandTotal: memo ? Math.round((memo.todayTotal + memo.previousBalance) * 100) / 100 : Number(order.total_amount),
            amountPaid: memo ? memo.paidOnOrder : Number(order.amount_paid) || 0,
            netBalance: memo ? memo.balanceNow : Number(order.total_amount) - (Number(order.amount_paid) || 0),
        };

        if (global.io && !result.replayed) {
            global.io.emit(result.merged ? 'order_status_updated' : 'order_created', result.merged ? { id: order.id } : order);
            global.io.emit('intelligent_products_changed');
            global.io.emit('customer_updated', { number: result.customerNumber, previous_due: calculation.netBalance });
        }

        let dispatchResult = null;
        if (sendWhatsApp && memo && !result.replayed) {
            dispatchResult = fishService.sendWhatsAppMessage(result.customerNumber, memo.text);
        }

        res.json({
            success: true,
            message: result.merged ? 'Items added to the open order for this address' : 'Fish order successfully created in OMS',
            data: {
                order,
                merged: result.merged,
                calculation,
                memoText: memo ? memo.text : '',
                whatsappDispatched: dispatchResult?.success || false
            }
        });
    } catch (err) {
        if (err instanceof OrderInputError) return res.status(err.status).json({ success: false, error: err.message, code: err.code });
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/orders/send-memo
 * Dispatch WhatsApp memo for an order
 */
router.post('/orders/send-memo', (req, res) => {
    try {
        const { phone, memoText } = req.body;
        if (!phone || !memoText) {
            return res.status(400).json({ success: false, error: 'Phone number and memo text are required' });
        }

        const result = fishService.sendWhatsAppMessage(phone, memoText);
        res.json({
            success: true,
            message: 'WhatsApp memo dispatched to delivery queue',
            data: result
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * GET /api/v1/fish/dues
 * Get list of fish buyers with outstanding dues (বাকির খাতা)
 */
router.get('/dues', async (req, res) => {
    try {
        const minDue = parseFloat(req.query.minDue) || 50;
        const customers = await fishService.getDueCustomers(req.tenantId, minDue);

        const totalOutstanding = customers.reduce((acc, curr) => acc + (parseFloat(curr.previous_due) || 0), 0);

        res.json({
            success: true,
            data: {
                totalCustomersWithDue: customers.length,
                totalOutstandingDue: Math.round(totalOutstanding),
                customers
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * POST /api/v1/fish/dues/send-reminder
 * 1-Click WhatsApp payment reminder dispatch
 */
router.post('/dues/send-reminder', async (req, res) => {
    try {
        const { phone, customerName, dueAmount, customNote } = req.body;
        if (!phone || dueAmount === undefined) {
            return res.status(400).json({ success: false, error: 'Customer phone and due amount are required' });
        }

        const businessName = await fishService.getBusinessName();
        const reminderText = `{আসসালামু আলাইকুম|নমস্কার|সুপ্রিয় গ্রাহক} *${customerName || 'সম্মানিত ক্রেতা'}*,\n\n` +
            `আশা করি ভালো আছেন। আপনার ফ্রেশ মাছের পূর্বের ক্রয় বাবদ *৳${parseFloat(dueAmount).toLocaleString()}* বকেয়া রয়েছে।\n\n` +
            (customNote ? `📌 *নোট:* ${customNote}\n\n` : '') +
            `📲 অনুগ্রহ করে বিকাশ/নগদে পরিশোধ করে ট্রানজেকশন আইডি জানাতে অনুরোধ করছি।\n\n` +
            `আপনার অব্যাহত সহযোগিতার জন্য ধন্যবাদ।${businessName ? `\n*${businessName}*` : ''}`;

        const result = fishService.sendWhatsAppMessage(phone, reminderText);
        res.json({
            success: true,
            message: 'Payment reminder dispatched to customer via WhatsApp',
            data: {
                ...result,
                reminderText
            }
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

module.exports = router;
