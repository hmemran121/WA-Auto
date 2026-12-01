const express = require('express');
const router = express.Router();
const { query } = require('../../core/database/db-pg');
const fishService = require('./fish-service');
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
            return res.status(400).json({ success: false, error: 'Rates array is required [{ id, price }]' });
        }

        await fishService.updateCatalogRates(rates, req.tenantId);
        res.json({
            success: true,
            message: 'Fish market rates updated successfully in catalog'
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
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
router.post('/rate-sheet/generate', (req, res) => {
    try {
        const { items, dateStr, customNote } = req.body;
        if (!items || !Array.isArray(items) || items.length === 0) {
            return res.status(400).json({ success: false, error: 'Items array is required' });
        }

        const template = fishService.generateDailyRateSpintax(items, dateStr, customNote);
        res.json({
            success: true,
            data: { template }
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
    try {
        const {
            customerNumber,
            customerName = 'সম্মানিত ক্রেতা',
            shippingAddress = '',
            items = [],
            packagingCharge = 0,
            deliveryCharge = 0,
            discount = 0,
            previousDue = 0,
            amountPaid = 0,
            orderNotes = '',
            sendWhatsApp = false
        } = req.body;

        if (!customerNumber) {
            return res.status(400).json({ success: false, error: 'Customer phone number is required' });
        }
        if (!items || items.length === 0) {
            return res.status(400).json({ success: false, error: 'At least one item is required' });
        }

        const cleanNumber = phoneFormatter.formatNumber(customerNumber);

        // 1. Calculate order financials
        const calc = fishService.calculateHybridOrder({
            items,
            packagingCharge,
            deliveryCharge,
            discount,
            previousDue,
            amountPaid
        });

        // Operator bargain cap (Phase A-3): discounts above min(৳50, 2% of items) need order.discount
        const discountError = checkDiscountAllowed(req.user.role, discount, calc.subtotal);
        if (discountError) {
            return res.status(403).json({ success: false, error: discountError, code: 'DISCOUNT_LIMIT' });
        }

        // 2. Ensure customer exists or update (Idempotent upsert)
        await query(`
            INSERT INTO customers (tenant_id, name, number, address, previous_due, created_at)
            VALUES ($1, $2, $3, $4, $5, NOW())
            ON CONFLICT (number) DO UPDATE 
            SET previous_due = EXCLUDED.previous_due,
                address = COALESCE(NULLIF(EXCLUDED.address, ''), customers.address);
        `, [req.tenantId, customerName, cleanNumber, shippingAddress, calc.netBalance]);

        // 3. Insert into orders table (OMS compatible)
        const paymentStatus = calc.netBalance === 0 ? 'paid' : (calc.amountPaid > 0 ? 'partial' : 'pending');
        const notes = `[মাছের অর্ডার] ${packagingCharge > 0 ? `[আইসবক্স ৳${packagingCharge}] ` : ''}${orderNotes}`.trim();

        const orderInsert = await query(`
            INSERT INTO orders (
                tenant_id, customer_number, status, total_amount, amount_paid, payment_status,
                items, delivery_charge, discount, due_added, order_notes, shipping_address, created_at
            )
            VALUES ($1, $2, 'pending', $3, $4, $5, $6, $7, $8, $9, $10, $11, NOW())
            RETURNING *;
        `, [
            req.tenantId,
            cleanNumber,
            calc.grandTotal,
            calc.amountPaid,
            paymentStatus,
            JSON.stringify(calc.items),
            calc.deliveryCharge,
            calc.discount,
            calc.previousDue,
            notes,
            shippingAddress
        ]);

        const order = orderInsert.rows[0];

        // B-1b: money taken with the order is a real payment row (the ledger credits it); it used to
        // live only in orders.amount_paid, invisible to payment history and the ledger.
        if (calc.amountPaid > 0) {
            await query(
                `INSERT INTO order_payments (order_id, amount, method, notes, kind, created_by)
                 VALUES ($1, $2, 'cash', 'Paid with fish order', 'payment', $3)`,
                [order.id, calc.amountPaid, req.user ? req.user.userId : null]
            );
        }

        // 4. Generate memo
        const { memoText } = fishService.formatFishMemo({
            customerName,
            items: calc.items,
            packagingCharge,
            deliveryCharge,
            discount,
            previousDue,
            amountPaid,
            orderId: order.id
        });

        // 5. Emit real-time OMS event to dashboard
        if (global.io) {
            global.io.emit('order_created', order);
            global.io.emit('customer_updated', { number: cleanNumber, previous_due: calc.netBalance });
        }

        // 6. Optional immediate WhatsApp dispatch
        let dispatchResult = null;
        if (sendWhatsApp) {
            dispatchResult = fishService.sendWhatsAppMessage(cleanNumber, memoText);
        }

        res.json({
            success: true,
            message: 'Fish order successfully created in OMS',
            data: {
                order,
                calculation: calc,
                memoText,
                whatsappDispatched: dispatchResult?.success || false
            }
        });
    } catch (err) {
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
router.post('/dues/send-reminder', (req, res) => {
    try {
        const { phone, customerName, dueAmount, customNote } = req.body;
        if (!phone || dueAmount === undefined) {
            return res.status(400).json({ success: false, error: 'Customer phone and due amount are required' });
        }

        const reminderText = `{আসসালামু আলাইকুম|নমস্কার|সুপ্রিয় গ্রাহক} *${customerName || 'সম্মানিত ক্রেতা'}*,\n\n` +
            `আশা করি ভালো আছেন। আপনার ফ্রেশ মাছের পূর্বের ক্রয় বাবদ *৳${parseFloat(dueAmount).toLocaleString()}* বকেয়া রয়েছে।\n\n` +
            (customNote ? `📌 *নোট:* ${customNote}\n\n` : '') +
            `📲 অনুগ্রহ করে বিকাশ/নগদে পরিশোধ করে ট্রানজেকশন আইডি জানাতে অনুরোধ করছি।\n\n` +
            `আপনার অব্যাহত সহযোগিতার জন্য ধন্যবাদ।\n*{CompanyName}*`;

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
