/**
 * ==============================================================================
 * Fish Business Domain Engine (Modular Extension - Enterprise Standard)
 * Adaptive Hybrid Architecture: Weight Pricing, Cutting Loss, Dynamic Catalog,
 * Direct OMS Order Bridge, Spintax Rate Sheet, and Unified Customer Due Ledger
 * ==============================================================================
 */

const { customerDueSql } = require('../../core/ledger/balances'); // B-1b: dues from the ledger once live
const { query, withTransaction } = require('../../core/database/db-pg');
const aiBrain = require('../../core/repositories/ai-brain');
const phoneFormatter = require('../../utils/phoneFormatter');
const { emitToService } = require('../../core/auth/socket-policy');

// Dressing loss factors by cutting style
const DRESSING_LOSS_PERCENT = {
    whole: 0,             // আস্ত মাছ (No loss)
    gutted_scaled: 10,    // পেট পরিষ্কার ও আঁশ তোলা (10% loss)
    steaks: 15,           // পিস/চাকা কাটা (15% loss)
    fillet: 35            // ফিলে করা (35% loss)
};

const CUT_STYLE_LABELS = {
    whole: 'আস্ত মাছ (No Cutting)',
    gutted_scaled: 'পেট পরিষ্কার ও আঁশ তোলা',
    steaks: 'চাকা/পিস কাটা',
    fillet: 'ফিলে/বনলেস',
    custom: 'কাস্টম কাটিং'
};

/**
 * Single item fish order calculation (Backward Compatible)
 */
const calculateFishOrder = ({
    grossWeightKg,
    pricePerKg,
    cutStyle = 'whole',
    iceBoxFee = 0,
    deliveryCharge = 0,
    discount = 0
}) => {
    const grossWeight = parseFloat(grossWeightKg) || 0;
    const rate = parseFloat(pricePerKg) || 0;
    const lossPercent = DRESSING_LOSS_PERCENT[cutStyle] !== undefined ? DRESSING_LOSS_PERCENT[cutStyle] : 0;
    const estimatedNetWeight = grossWeight * (1 - (lossPercent / 100));

    const fishSubtotal = Math.round(grossWeight * rate);
    const totalAmount = Math.max(0, fishSubtotal + (parseFloat(iceBoxFee) || 0) + (parseFloat(deliveryCharge) || 0) - (parseFloat(discount) || 0));

    return {
        grossWeightKg: grossWeight,
        estimatedNetWeightKg: Number(estimatedNetWeight.toFixed(2)),
        cutStyle,
        lossPercent,
        pricePerKg: rate,
        fishSubtotal,
        iceBoxFee: parseFloat(iceBoxFee) || 0,
        deliveryCharge: parseFloat(deliveryCharge) || 0,
        discount: parseFloat(discount) || 0,
        totalAmount
    };
};

/**
 * Adaptive Hybrid Multi-Item Order Calculator
 * Handles Whole Fish, Gross-Weight Cuts, Net-Weight Cuts, and Mixed Products
 */
const calculateHybridOrder = ({
    items = [],
    packagingCharge = 0,
    deliveryCharge = 0,
    discount = 0,
    previousDue = 0,
    amountPaid = 0
}) => {
    let subtotal = 0;
    const processedItems = items.map((item, idx) => {
        const grossWeight = parseFloat(item.grossWeightKg ?? item.qty) || 1;
        const rate = parseFloat(item.pricePerKg ?? item.price) || 0;
        const cutStyle = item.cutStyle || 'whole';
        const customLoss = item.customLossPct !== undefined ? parseFloat(item.customLossPct) : null;
        
        const lossPercent = customLoss !== null && !isNaN(customLoss) 
            ? customLoss 
            : (DRESSING_LOSS_PERCENT[cutStyle] !== undefined ? DRESSING_LOSS_PERCENT[cutStyle] : 0);
        
        const estimatedNetWeight = Number((grossWeight * (1 - (lossPercent / 100))).toFixed(2));
        const pricingBasis = item.pricingBasis || 'gross'; // 'gross' | 'net'
        
        // If pricing is net weight and cutting was performed, bill by net weight; else bill by gross weight
        const billableWeight = (pricingBasis === 'net' && cutStyle !== 'whole') ? estimatedNetWeight : grossWeight;
        const itemTotal = Math.round(billableWeight * rate);
        
        subtotal += itemTotal;

        return {
            id: item.id || `item-${idx + 1}`,
            productId: item.productId || null,
            name: item.name || 'মাছ / পণ্য',
            grossWeightKg: grossWeight,
            estimatedNetWeightKg: estimatedNetWeight,
            cutStyle,
            cutStyleLabel: CUT_STYLE_LABELS[cutStyle] || cutStyle,
            lossPercent,
            pricingBasis,
            pricePerKg: rate,
            billableWeight,
            itemTotal,
            showCuttingOnMemo: item.showCuttingOnMemo !== false
        };
    });

    const packFee = parseFloat(packagingCharge) || 0;
    const delCharge = parseFloat(deliveryCharge) || 0;
    const disc = parseFloat(discount) || 0;
    const prevDue = parseFloat(previousDue) || 0;
    const paid = parseFloat(amountPaid) || 0;

    const currentOrderTotal = subtotal + packFee + delCharge - disc;
    const grandTotal = Math.max(0, currentOrderTotal + prevDue);
    const netBalance = Math.max(0, grandTotal - paid);

    return {
        items: processedItems,
        subtotal,
        packagingCharge: packFee,
        deliveryCharge: delCharge,
        discount: disc,
        previousDue: prevDue,
        currentOrderTotal,
        grandTotal,
        amountPaid: paid,
        netBalance
    };
};

/**
 * The name messages are signed with (AI Brain → business profile), '' when none is saved: the name line is then
 * left out. Not written as {CompanyName}: the WhatsApp worker would send that word itself.
 */
const getBusinessName = async () => {
    try {
        return String((await aiBrain.getBusinessProfile()).company_name || '').trim();
    } catch (e) {
        console.error('[Fish] Business name not read:', e.message);
        return '';
    }
};

/**
 * Generate Spintax-enabled Morning Fish Market Price List. A fish with sizes ([{ name, price }]) lists the price
 * of each size; its base prices are left out (they contradict the sizes).
 */
const generateDailyRateSpintax = (items, dateStr = '', customNote = '', businessName = '') => {
    const today = dateStr || new Date().toLocaleDateString('bn-BD', { day: 'numeric', month: 'long', year: 'numeric' });

    let itemLines = items.map((item) => {
        const wholesale = item.wholesaleRate || item.purchase_price || '';
        const retail = item.retailRate || item.price || '';
        const sizeInfo = item.size || 'স্ট্যান্ডার্ড সাইজ';
        const sizes = (Array.isArray(item.sizes) ? item.sizes : []).filter((s) => s && s.name && s.price);
        if (sizes.length) {
            return `🐟 *${item.name}*\n` + sizes
                .map((s) => `   • ${s.name}: ৳${s.price}${/(প্রতি কেজি|per kg)/i.test(s.name) ? '' : ' /কেজি'}`).join('\n');
        }

        return `🐟 *${item.name}* (${sizeInfo})\n` +
               (wholesale ? `   • পাইকারি দর: ৳${wholesale} /কেজি\n` : '') +
               (retail ? `   • খুচরা দর: ৳${retail} /কেজি` : '');
    }).join('\n\n');

    const template = `{আসসালামু আলাইকুম|নমস্কার|সুপ্রিয় গ্রাহক},\n\n` +
        `📅 *আজকের তাজা মাছের বাজার দর (${today})*\n` +
        `{নদী ও সাগরের সম্পূর্ণ ফরমালিনমুক্ত তাজা মাছের সংগ্রহ|আজকের ভোরে সংগৃহীত ফ্রেশ মাছের দরদাম}:\n\n` +
        `${itemLines}\n\n` +
        (customNote ? `📌 *বিশেষ দ্রষ্টব্য:* ${customNote}\n\n` : '') +
        `📦 {প্যাকেজিং: থার্মোকল আইস বক্সে সুরক্ষিত ডেলিভারি|হোম ডেলিভারি সুবিধা আছে}\n` +
        `📲 {অর্ডার করতে সরাসরি মেসেজে জানান অথবা কল করুন|বুকিংয়ের জন্য আপনার পছন্দ জানান}.\n` +
        `{ধন্যবাদান্তে|আন্তরিক শুভেচ্ছাসহ}${businessName ? `,\n*${businessName}*` : ''}`;

    return template;
};

/**
 * Format Professional WhatsApp Memo Text (Adaptive Simple vs Transparent)
 */
const formatFishMemo = ({
    customerName,
    items = [],
    packagingCharge = 0,
    deliveryCharge = 0,
    discount = 0,
    previousDue = 0,
    amountPaid = 0,
    orderId = '',
    businessName = ''
}) => {
    const calc = calculateHybridOrder({
        items,
        packagingCharge,
        deliveryCharge,
        discount,
        previousDue,
        amountPaid
    });

    let itemsText = '';
    calc.items.forEach(it => {
        const hasCutting = it.cutStyle !== 'whole';
        if (it.showCuttingOnMemo && hasCutting) {
            itemsText += `▫️ *${it.name}*\n` +
                         `   • গ্রস ওজন: ${it.grossWeightKg} কেজি @ ৳${it.pricePerKg.toLocaleString()} = *৳${it.itemTotal.toLocaleString()}*\n` +
                         `   • কাটিং: ${it.cutStyleLabel} (ডেলিভারি ওজন: ~${it.estimatedNetWeightKg} কেজি)\n`;
        } else {
            itemsText += `▫️ *${it.name}* (${it.grossWeightKg} কেজি @ ৳${it.pricePerKg.toLocaleString()}) = *৳${it.itemTotal.toLocaleString()}*\n`;
        }
    });

    let memo = `{আসসালামু আলাইকুম|সুপ্রিয় গ্রাহক} *${customerName || 'সম্মানিত ক্রেতা'}*,\n` +
        `আপনার মাছের অর্ডারের বিস্তারিত বিবরণ নিচে দেওয়া হলো:\n\n` +
        `${orderId ? `🧾 *অর্ডার আইডি:* #${orderId}\n` : ''}` +
        `🛒 *মাছের বিবরণ:*\n${itemsText}\n` +
        `💵 *সাবটোটাল:* ৳${calc.subtotal.toLocaleString()}\n` +
        (calc.packagingCharge > 0 ? `📦 *আইস ও থার্মোকল বক্স চার্জ:* ৳${calc.packagingCharge.toLocaleString()}\n` : '') +
        (calc.deliveryCharge > 0 ? `🚚 *ডেলিভারি চার্জ:* ৳${calc.deliveryCharge.toLocaleString()}\n` : '') +
        (calc.discount > 0 ? `🏷️ *বিশেষ ছাড়:* -৳${calc.discount.toLocaleString()}\n` : '') +
        (calc.previousDue > 0 ? `📒 *পূর্বের বকেয়া:* ৳${calc.previousDue.toLocaleString()}\n` : '') +
        `─────────────────────\n` +
        `💰 *সর্বমোট বিল:* *৳${calc.grandTotal.toLocaleString()}*\n` +
        (calc.amountPaid > 0 ? `✅ *পরিশোধিত:* ৳${calc.amountPaid.toLocaleString()}\n` : '') +
        `📌 *অবশিষ্ট বকেয়া:* *৳${calc.netBalance.toLocaleString()}*\n\n` +
        `📦 {প্যাকেজিং: থার্মোকল আইস বক্সে সুরক্ষিত অবস্থায় পৌঁছে দেওয়া হবে|তাজা মাছ বরফ বক্সে পাঠানো হচ্ছে}.\n` +
        `{ধন্যবাদান্তে|আন্তরিক শুভেচ্ছাসহ}${businessName ? `,\n*${businessName}*` : ''}`;

    return {
        memoText: memo,
        calculation: calc
    };
};

/**
 * Fetch live products from intelligent_product_catalog
 */
const getFishCatalog = async (tenantId) => {
    const effectiveTenantId = tenantId || '00000000-0000-0000-0000-000000000001';
    const res = await query(`
        SELECT id, name, price, regular_price, sale_price, stock_quantity, stock_status, 
               category_id, image_url, description, variants
        FROM intelligent_product_catalog
        WHERE (tenant_id = $1 OR tenant_id = '00000000-0000-0000-0000-000000000001' OR tenant_id IS NULL)
        ORDER BY updated_at DESC, id DESC;
    `, [effectiveTenantId]);

    // sizes: the variants with the names orders use
    const { variantList, variantNameOf } = require('../../core/orders/order-items'); // here: it requires this file
    return res.rows.map(({ variants, ...product }) => ({
        ...product,
        sizes: variantList(variants)
            .map((v, i) => (v && typeof v === 'object' ? { name: variantNameOf(v, i), price: String(v.price ?? '') } : null))
            .filter(Boolean),
    }));
};

/**
 * Add a new fish product to intelligent_product_catalog
 */
const addFishProduct = async ({ name, price, stockQuantity = 10, imageUrl = null, tenantId }) => {
    const targetTenant = tenantId || '00000000-0000-0000-0000-000000000001';
    const res = await query(`
        INSERT INTO intelligent_product_catalog (tenant_id, name, price, stock_quantity, stock_status, image_url, source, created_at, updated_at)
        VALUES ($1, $2, $3, $4, 1, $5, 'manual', NOW(), NOW())
        RETURNING *;
    `, [targetTenant, name, String(price || '500'), parseInt(stockQuantity, 10) || 10, imageUrl]);
    return res.rows[0];
};

/**
 * Delete a fish product from intelligent_product_catalog
 */
const deleteFishProduct = async (id, tenantId) => {
    await query(`
        DELETE FROM intelligent_product_catalog
        WHERE id = $1 AND (tenant_id = $2 OR tenant_id = '00000000-0000-0000-0000-000000000001' OR tenant_id IS NULL);
    `, [id, tenantId]);
    return true;
};

/** A refused rate update; the route answers with this status. */
const rateError = (message, status) => Object.assign(new Error(message), { status });

const ratePrice = (value, label) => {
    const price = String(value ?? '').replace(/[৳,\s]/g, '');
    if (!/^\d+(\.\d+)?$/.test(price) || Number(price) <= 0 || Number(price) > 10000000) {
        throw rateError(`"${label}" needs a price above 0. Nothing was saved.`, 400);
    }
    return price;
};

/**
 * Bulk update daily prices in intelligent_product_catalog: all of them, or none when one is refused.
 * rateUpdates: [{ id, price?, sizes?: [{ name, price }] }]; size names as in getFishCatalog(). A size's price is
 * what the AI quotes and what an order for that size costs. Orders change the stock inside the same JSON, so the
 * row is locked and only the price is replaced.
 */
const updateCatalogRates = async (rateUpdates = [], tenantId) => {
    const { variantList, variantNameOf } = require('../../core/orders/order-items'); // here: it requires this file
    const updates = rateUpdates
        .filter((u) => u && u.id && (u.price !== undefined || (Array.isArray(u.sizes) && u.sizes.length)))
        .sort((x, y) => Number(x.id) - Number(y.id)); // one lock order for everybody
    await withTransaction(async (client) => {
        for (const { id, price, sizes } of updates) {
            const { rows: [product] } = await client.query(`
                SELECT name, variants FROM intelligent_product_catalog
                WHERE id = $1 AND (tenant_id = $2 OR tenant_id = '00000000-0000-0000-0000-000000000001' OR tenant_id IS NULL)
                FOR UPDATE;
            `, [id, tenantId]);
            if (!product) throw rateError('A product on the sheet is no longer in the catalog. Nothing was saved; refresh and try again.', 409);
            if (price !== undefined) {
                await client.query('UPDATE intelligent_product_catalog SET price = $1, updated_at = NOW() WHERE id = $2',
                    [ratePrice(price, product.name), id]);
            }
            if (!Array.isArray(sizes) || !sizes.length) continue;
            const list = variantList(product.variants);
            for (const size of sizes) {
                const matches = list.filter((v, i) => v && typeof v === 'object' && variantNameOf(v, i) === String(size.name).trim());
                if (matches.length !== 1) throw rateError(`"${product.name}" has no single size "${size.name}". Nothing was saved; refresh and try again.`, 409);
                matches[0].price = ratePrice(size.price, `${product.name} (${size.name})`);
            }
            await client.query('UPDATE intelligent_product_catalog SET variants = $1::jsonb, updated_at = NOW() WHERE id = $2',
                [JSON.stringify(Array.isArray(product.variants) ? list : { ...product.variants, items: list }), id]);
        }
    });
    return true;
};

/**
 * Save rate sheet into templates table for 1-click campaign scheduling
 */
const saveRateSheetTemplate = async ({ tenantId, title, content }) => {
    const res = await query(`
        INSERT INTO templates (tenant_id, title, content, category, is_pinned)
        VALUES ($1, $2, $3, 'মাছের বাজার দর', 1)
        RETURNING id, title, content, category, created_at;
    `, [tenantId, title || `মাছের দৈনিক দরপত্র - ${new Date().toLocaleDateString('bn-BD')}`, content]);

    return res.rows[0];
};

/**
 * Search customers in customers table for quick auto-complete
 */
const searchCustomers = async (searchQuery, tenantId) => {
    const term = `%${searchQuery.trim()}%`;
    const res = await query(`
        SELECT * FROM (
            SELECT id, name, number, address, ${customerDueSql('c')} AS previous_due, last_purchase, funnel_notes as notes
            FROM customers c
            WHERE (tenant_id = $1 OR tenant_id = '00000000-0000-0000-0000-000000000001' OR tenant_id IS NULL) -- single-tenant launch: OMS-created customers have no tenant yet
              AND (name ILIKE $2 OR number ILIKE $2)
        ) x
        ORDER BY previous_due DESC, name ASC
        LIMIT 20;
    `, [tenantId, term]);

    return res.rows;
};

/**
 * Fetch customers with outstanding fish credit (বাকির খাতা)
 */
const getDueCustomers = async (tenantId, minDue = 50) => {
    const res = await query(`
        SELECT * FROM (
            SELECT id, name, number, company_name, ${customerDueSql('c')} AS previous_due, last_purchase
            FROM customers c
            WHERE (tenant_id = $1 OR tenant_id = '00000000-0000-0000-0000-000000000001' OR tenant_id IS NULL) -- single-tenant launch: OMS-created customers have no tenant yet
        ) x
        WHERE previous_due >= $2
        ORDER BY previous_due DESC;
    `, [tenantId, minDue]);

    return res.rows;
};

/**
 * Dispatch message via WhatsApp service using global.io
 */
const sendWhatsAppMessage = (phone, text) => {
    if (!phone || !text) throw new Error('Phone number and message text are required');
    const cleanNumber = phoneFormatter.formatNumber(phone);
    const chatId = `${cleanNumber}@c.us`;

    if (global.io) {
        // The worker reads the body from `text` (whatsapp-service.js service_send_message handler);
        // this used to send `message`, so fish memos/reminders went out without their text.
        // Sent to the worker's room only (Phase A-4), never broadcast to browsers.
        emitToService(global.io, 'service_send_message', {
            chatId,
            to: cleanNumber,
            text,
            sentVia: 'system'
        });
        return { success: true, chatId, dispatched: true };
    } else {
        return { success: false, error: 'Socket.io connection to WhatsApp service is offline' };
    }
};

module.exports = {
    DRESSING_LOSS_PERCENT,
    CUT_STYLE_LABELS,
    calculateFishOrder,
    calculateHybridOrder,
    getBusinessName,
    generateDailyRateSpintax,
    formatFishMemo,
    getFishCatalog,
    addFishProduct,
    deleteFishProduct,
    updateCatalogRates,
    saveRateSheetTemplate,
    searchCustomers,
    getDueCustomers,
    sendWhatsAppMessage
};
