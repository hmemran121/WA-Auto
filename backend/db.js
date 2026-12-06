const path = require('path');
const { formatNumber } = require('./utils/phoneFormatter');
const { toMoney } = require('./utils/money');
const { parseJson } = require('./utils/json');
const { PostgresAdapter, runOutsideTransaction } = require('./core/database/db-adapter');
// B-4: ported domains live in core/repositories/; db.js re-exports them (callers unchanged)
const aiUsageRepo = require('./core/repositories/ai-usage');
const aiConfigsRepo = require('./core/repositories/ai-configs');
const messagesRepo = require('./core/repositories/messages');
const outboxRepo = require('./core/repositories/outbox');
const aiQueueRepo = require('./core/repositories/ai-queue');
const customersRepo = require('./core/repositories/customers');
const groupsRepo = require('./core/repositories/groups');
const templatesRepo = require('./core/repositories/templates');
const settingsRepo = require('./core/repositories/settings');
const mediaAssetsRepo = require('./core/repositories/media-assets');
const waAccountRepo = require('./core/repositories/whatsapp-account');
const sendBlocklistRepo = require('./core/repositories/send-blocklist');
const campaignRecipientsRepo = require('./core/repositories/campaign-recipients');
const analyticsRepo = require('./core/repositories/analytics');
const campaignsRepo = require('./core/repositories/campaigns');
const aiBrainRepo = require('./core/repositories/ai-brain');
const semanticCacheRepo = require('./core/repositories/semantic-cache');
const ordersRepo = require('./core/repositories/orders');
const { campaignAttachments } = require('./core/messaging/campaign-media');
const campaignPolicy = require('./core/messaging/campaign-policy');
const audienceGuard = require('./core/messaging/audience-guard');

// PostgreSQL only (Phase B-4 removed the SQLite driver). The adapter keeps the callback-style
// db.run/get/all API that the functions below still use.
if (process.env.DB_DRIVER && process.env.DB_DRIVER !== 'postgres') {
    throw new Error(`DB_DRIVER=${process.env.DB_DRIVER} is no longer supported: only PostgreSQL is.`);
}
console.log('[DATABASE] 🐘 Enterprise PostgreSQL 16 Driver Active (Zero-Latency Adapter Connected)');
const db = new PostgresAdapter();

// [MUTEX ENGINE] - Prevents transaction overlaps in async context
const dbQueue = [];
let dbProcessing = false;

const processQueue = async () => {
    if (dbProcessing || dbQueue.length === 0) return;
    dbProcessing = true;
    const { task, resolve, reject } = dbQueue.shift();
    try {
        // Each queued task starts with no transaction scope, so it can never join (or be committed
        // with) a transaction opened by whatever code happened to trigger processQueue().
        const result = await runOutsideTransaction(() => task());
        resolve(result);
    } catch (err) {
        reject(err);
    } finally {
        dbProcessing = false;
        processQueue();
    }
};

const enqueue = (task) => new Promise((resolve, reject) => {
    dbQueue.push({ task, resolve, reject });
    processQueue();
});

/**
 * COMMIT the current db.serialize() transaction and continue only if it really committed.
 * (A bare db.run('COMMIT') followed by resolve() reported success even when PostgreSQL had rolled
 * the transaction back because an earlier statement failed.)
 */
const commitThen = (onCommitted, onFailed) => db.run('COMMIT', (err) => (err ? onFailed(err) : onCommitted()));

// Schema: PostgreSQL only, managed by backend/migrations (node-pg-migrate). The old SQLite driver and
// its inline schema were removed in Phase B-4.

const dbUtils = {
    // Messages
    addMessage: messagesRepo.addMessage,
    getMessages: messagesRepo.getMessages,
    getMessagesPaginated: messagesRepo.getMessagesPaginated,
    getChatHistory: messagesRepo.getChatHistory,
    updateMessageReaction: messagesRepo.updateMessageReaction,

    // Customers
    addCustomer: customersRepo.addCustomer,
    getCustomers: customersRepo.getCustomers,
    updateCustomer: customersRepo.updateCustomer,

    manageSavedAddress: customersRepo.manageSavedAddress,
    updateCustomerScore: customersRepo.updateCustomerScore,
    deleteCustomer: customersRepo.deleteCustomer,
    bulkDeleteCustomers: customersRepo.bulkDeleteCustomers,
    syncCustomer: customersRepo.syncCustomer,
    updateCustomerIntel: customersRepo.updateCustomerIntel,

    getConversationContext: messagesRepo.getConversationContext,

    getEnhancedConversationContext: messagesRepo.getEnhancedConversationContext,

    getCustomerAIStatus: customersRepo.getCustomerAIStatus,

    updateCustomerAIStatusByNumber: customersRepo.updateCustomerAIStatusByNumber,

    updateCustomerMetrics: customersRepo.updateCustomerMetrics,
    updateCustomerTags: customersRepo.updateCustomerTags,

    // Groups
    getGroups: groupsRepo.getGroups,
    addGroup: groupsRepo.addGroup,
    deleteGroup: groupsRepo.deleteGroup,
    getContactsByGroup: groupsRepo.getContactsByGroup,
    addContactToGroup: groupsRepo.addContactToGroup,
    syncGroupContacts: groupsRepo.syncGroupContacts,

    // Remove a single contact from a specific group only (does NOT delete the contact from the system)
    removeContactFromGroup: groupsRepo.removeContactFromGroup,

    bulkAddContactsWithGroup: async (contacts, groupId) => {
        const results = [];
        for (const contact of contacts) {
            const cleanNumber = formatNumber(contact.number);
            const res = await dbUtils.syncCustomer(contact.name, cleanNumber);
            if (groupId) {
                await dbUtils.addContactToGroup(res.id, groupId);
            }
            results.push(res);
        }
        return results;
    },

    // Templates
    getTemplates: templatesRepo.getTemplates,
    addTemplate: templatesRepo.addTemplate,
    updateTemplate: templatesRepo.updateTemplate,
    deleteTemplate: templatesRepo.deleteTemplate,
    getTemplateById: templatesRepo.getTemplateById,

    getPeakHourAnalytics: templatesRepo.getPeakHourAnalytics,

    getMediaPerformanceAnalytics: templatesRepo.getMediaPerformanceAnalytics,

    getAudiencePerformanceAnalytics: templatesRepo.getAudiencePerformanceAnalytics,
    incrementTemplateUsage: templatesRepo.incrementTemplateUsage,
    toggleTemplatePin: templatesRepo.toggleTemplatePin,

    /* Bot Rules functions removed */

    // Statistics
    getContactStats: customersRepo.getContactStats,
    getContactHistory: customersRepo.getContactHistory,
    getContactHistoryByPhone: customersRepo.getContactHistoryByPhone,
    getDuplicates: customersRepo.getDuplicates,
    mergeContacts: customersRepo.mergeContacts,

    // Analytics
    addTemplateAnalytic: templatesRepo.addTemplateAnalytic,
    updateTemplateAnalyticStatus: templatesRepo.updateTemplateAnalyticStatus,
    recordTemplateResponse: templatesRepo.recordTemplateResponse,
    close: () => {
        return new Promise((resolve, reject) => {
            db.close((err) => {
                if (err) reject(err);
                else resolve();
            });
        });
    },
    getTemplateAnalytics: templatesRepo.getTemplateAnalytics,
    getTemplateInteractionDetails: templatesRepo.getTemplateInteractionDetails,

    // Messages - Single record lookup and hard delete
    getMessageById: messagesRepo.getMessageById,

    /**
     * getDeleteCandidates — Smart Bulk Delete query
     * @param {number[]} templateIds    — which campaigns to look in
     * @param {string}   statusFilter   — 'not_read' | 'not_delivered' | 'not_replied' | 'all'
     * @param {string[]} numberFilter   — optional specific phone numbers (empty = all)
     */
    getDeleteCandidates: templatesRepo.getDeleteCandidates,

    /**
     * getTemplateSendGroups — Returns recipients grouped by template + send date
     * Used to power the "Campaign Date Chooser" popup in Smart Bulk Delete
     * @param {number[]} templateIds
     * @returns {Promise<GroupedSendData>}
     */
    getTemplateSendGroups: templatesRepo.getTemplateSendGroups,

    // ── Unified Campaigns ───────────────────────────────────────────────────

    createScheduledCampaign: campaignsRepo.createScheduledCampaign,

    getAllCampaigns: campaignsRepo.getAllCampaigns,

    getScheduledCampaignById: campaignsRepo.getScheduledCampaignById,

    getScheduledCampaigns: campaignsRepo.getScheduledCampaigns,

    getDueCampaigns: campaignsRepo.getDueCampaigns,

    updateScheduledCampaignStatus: campaignsRepo.updateScheduledCampaignStatus,

    incrementCampaignFailCount: campaignsRepo.incrementCampaignFailCount,

    toggleScheduledCampaignPause: campaignsRepo.toggleScheduledCampaignPause,

    cancelScheduledCampaign: campaignsRepo.cancelScheduledCampaign,

    deleteScheduledCampaign: campaignsRepo.deleteScheduledCampaign,
    resumeScheduledCampaign: campaignsRepo.resumeScheduledCampaign,
    getCampaignMessages: campaignsRepo.getCampaignMessages,

    bulkInsertCancelledMessages: campaignsRepo.bulkInsertCancelledMessages,

    clearFailedMessagesAndDecrementCount: campaignsRepo.clearFailedMessagesAndDecrementCount,

    // ── App Settings ──────────────────────────────────────────────────────────
    getSetting: settingsRepo.getSetting,

    setSetting: settingsRepo.setSetting,

    getAllSettings: settingsRepo.getAllSettings,

    // ── Active Executions (Persistence) ───────────────────────────────────────
    saveActiveExecution: campaignsRepo.saveActiveExecution,

    getActiveExecutions: campaignsRepo.getActiveExecutions,

    updateActiveExecutionProgress: campaignsRepo.updateActiveExecutionProgress,

    /** Marks the recipient about to be sent (crash safety: recovery skips it instead of re-sending). */
    markActiveExecutionInFlight: campaignsRepo.markActiveExecutionInFlight,

    removeActiveExecution: campaignsRepo.removeActiveExecution,

    // ── Media Assets (SIS) ───────────────────────────────────────────────────
    getAssetByHash: mediaAssetsRepo.getAssetByHash,

    saveAsset: mediaAssetsRepo.saveAsset,

    markAssetProtected: mediaAssetsRepo.markAssetProtected,

    getDailySentCount: analyticsRepo.getDailySentCount,

    /**
     * Daily campaign quota: the lower of Settings › daily limit and today's warm-up limit
     * (Settings › Campaign Rules). { reached, sent, limit, warmup: { day, limit } | null }
     */
    isDailyLimitReached: async () => {
        const settings = await dbUtils.getAllSettings();
        const warm = campaignPolicy.warmupToday(await campaignPolicy.getPolicy());
        const limits = [];
        if (settings.enable_daily_limit !== 'false') limits.push(parseInt(settings.daily_limit || 600, 10) || 600);
        if (warm) limits.push(warm.limit);
        if (limits.length === 0) return { reached: false, warmup: null };

        const limit = Math.min(...limits);
        const sentToday = await dbUtils.getDailySentCount();

        return {
            reached: sentToday >= limit,
            sent: sentToday,
            limit: limit,
            warmup: warm,
        };
    },

    // ── AI Brain Architecture ──────────────────────────────────────────────────

    // Business Profile (Singleton)
    getBusinessProfile: aiBrainRepo.getBusinessProfile,

    saveBusinessProfile: aiBrainRepo.saveBusinessProfile,

    // AI Products
    getAIProducts: aiBrainRepo.getAIProducts,

    getAIProductById: aiBrainRepo.getAIProductById,

    countAIProducts: aiBrainRepo.countAIProducts,

    countAIProductsPendingVector: aiBrainRepo.countAIProductsPendingVector,

    addAIProduct: aiBrainRepo.addAIProduct,

    updateAIProduct: aiBrainRepo.updateAIProduct,

    deleteAIProduct: aiBrainRepo.deleteAIProduct,

    bulkDeleteAIProducts: aiBrainRepo.bulkDeleteAIProducts,

    bulkDeleteAIProductsByFilter: aiBrainRepo.bulkDeleteAIProductsByFilter,

    // Knowledge Documents
    getKnowledgeDocuments: aiBrainRepo.getKnowledgeDocuments,

    updateKnowledgeDocument: aiBrainRepo.updateKnowledgeDocument,

    addKnowledgeDocument: aiBrainRepo.addKnowledgeDocument,

    incrementKnowledgeUsage: aiBrainRepo.incrementKnowledgeUsage,

    syncKnowledgePins: aiBrainRepo.syncKnowledgePins,

    getPinsForProduct: aiBrainRepo.getPinsForProduct,

    // ── Product Categories ───────────────────────────────────────────────────
    getCategories: aiBrainRepo.getCategories,

    addCategory: aiBrainRepo.addCategory,

    updateCategory: aiBrainRepo.updateCategory,

    deleteCategory: aiBrainRepo.deleteCategory,

    deleteKnowledgeDocument: aiBrainRepo.deleteKnowledgeDocument,

    // Frontier Management (Enterprise Optimization)
    addToFrontier: aiBrainRepo.addToFrontier,

    checkFrontier: aiBrainRepo.checkFrontier,

    clearFrontier: aiBrainRepo.clearFrontier,

    // ── WhatsApp Account Management ──────────────────────────────────────────
    updateConnectedAccount: waAccountRepo.updateConnectedAccount,

    getConnectedAccount: waAccountRepo.getConnectedAccount,

    clearConnectedAccount: waAccountRepo.clearConnectedAccount,
    // --- AI Brain Command Center Methods ---
    logAIInteraction: aiUsageRepo.logAIInteraction,
    // --- Send blocklist (opt-out / not on WhatsApp): campaigns skip these numbers ---
    isNumberBlocked: async (phone) => sendBlocklistRepo.isBlocked(phone, undefined, (await campaignPolicy.getPolicy()).tracking.not_on_whatsapp_recheck_days),
    addToSendBlocklist: sendBlocklistRepo.add,
    // --- Campaign recipients (per-number tracking: sent / delivered / read / replied / failed / skipped) ---
    recordCampaignRecipient: campaignRecipientsRepo.recordOutcome,
    campaignFailedPhones: campaignRecipientsRepo.failedPhones,
    markCampaignRecipientAck: campaignRecipientsRepo.markAck,
    recordCampaignReply: async (phone, text) => campaignRecipientsRepo.recordReply(phone, text, undefined, (await campaignPolicy.getPolicy()).tracking.reply_window_days),
    campaignAudienceExclusions: audienceGuard.exclusions,
    campaignHealth: audienceGuard.health,
    lowerDailyLimitForSafety: audienceGuard.lowerDailyLimit,
    setCampaignExtras: campaignsRepo.setCampaignExtras,
    markCampaignOptOut: async (phone) => campaignRecipientsRepo.markOptOut(phone, undefined, (await campaignPolicy.getPolicy()).tracking.reply_window_days),
    addCustomerTags: customersRepo.addCustomerTags,
    getAIIntentAnalytics: analyticsRepo.getAIIntentAnalytics,

    getAILogs: analyticsRepo.getAILogs,

    // --- New AI API Management Methods ---
    getAIConfigs: aiConfigsRepo.getAIConfigs,

    getAIConfigLogs: analyticsRepo.getAIConfigLogs,

    addAIConfig: aiConfigsRepo.addAIConfig,

    updateAIConfig: aiConfigsRepo.updateAIConfig,

    deleteAIConfig: aiConfigsRepo.deleteAIConfig,

    getActiveAIConfigs: aiConfigsRepo.getActiveAIConfigs,

    setAIConfigStatus: aiConfigsRepo.setAIConfigStatus,

    getAIUsageStats: analyticsRepo.getAIUsageStats,

    getAIConfigStats: analyticsRepo.getAIConfigStats,

    getAIAnalytics: analyticsRepo.getAIAnalytics,
    getPersonalizationData: ordersRepo.getPersonalizationData,

    // Order Handlers
    verifyOrder: ordersRepo.verifyOrder,

    getCustomerByNumber: customersRepo.getCustomerByNumber,

    getOrders: ordersRepo.getOrders,

    getOrderById: ordersRepo.getOrderById,

    getCustomerFinancialDNA: ordersRepo.getCustomerFinancialDNA,

    getCustomerFinancialLedger: ordersRepo.getCustomerFinancialLedger,

    appendOrderNote: ordersRepo.appendOrderNote,

    getPreviousUnpaidOrders: ordersRepo.getPreviousUnpaidOrders,

    getOrderLogs: ordersRepo.getOrderLogs,

    getMergedPredecessorsRecursive: ordersRepo.getMergedPredecessorsRecursive,

    findActiveSuccessiveMaster: ordersRepo.findActiveSuccessiveMaster,

    getDetailedDebtChain: ordersRepo.getDetailedDebtChain,

    getOrderPayments: ordersRepo.getOrderPayments,

    getIntelligenceStats: customersRepo.getIntelligenceStats,

    // Intent Management Helpers
    getIntents: aiBrainRepo.getIntents,

    addIntent: aiBrainRepo.addIntent,

    deleteIntent: aiBrainRepo.deleteIntent,

    // Outbox Persistence Layer
    addOutgoingQueue: outboxRepo.addOutgoingQueue,

    getPendingFromOutbox: outboxRepo.getPendingFromOutbox,

    updateOutboxStatus: outboxRepo.updateOutboxStatus,

    deleteFromOutbox: outboxRepo.deleteFromOutbox,

    resetStaleOutbox: outboxRepo.resetStaleOutbox,

    resetStaleAIConfigs: aiConfigsRepo.resetStaleAIConfigs,

    // AI Generation Queue Helpers
    addAIRetryTask: aiQueueRepo.addAIRetryTask,

    getPendingAIRetryTasks: aiQueueRepo.getPendingAIRetryTasks,

    updateAIRetryStatus: aiQueueRepo.updateAIRetryStatus,

    deleteAIRetryTask: aiQueueRepo.deleteAIRetryTask,

    hasRepliedSince: aiQueueRepo.hasRepliedSince,

    resetStaleAIRetryTasks: aiQueueRepo.resetStaleAIRetryTasks,

    // ── Smart Finance & Procurement Logic ──────────────────────────────────────────

    getProcurements: (batchId = null) => {
        return new Promise((resolve, reject) => {
            const filter = batchId ? "WHERE p.batch_id = ?" : "";
            const params = batchId ? [batchId] : [];
            db.all(`
                SELECT p.*, c.name as product_name, c.sku as product_sku 
                FROM stock_procurements p
                JOIN intelligent_product_catalog c ON p.product_id = c.id
                ${filter}
                ORDER BY p.purchase_date DESC
            `, params, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
    },

    getProcurementBatches: () => {
        return new Promise((resolve, reject) => {
            db.all(`
                SELECT 
                    batch_id,
                    supplier,
                    purchase_date as date,
                    SUM(quantity) as total_qty,
                    SUM(quantity * purchase_price) as total_investment,
                    SUM(quantity * landed_cost) as total_landed_investment,
                    COUNT(id) as item_count
                FROM stock_procurements
                GROUP BY batch_id
                ORDER BY date DESC
            `, (err, rows) => {
                if (err) reject(err);
                else resolve(rows);
            });
        });
    },

    addProcurement: (data) => {
        return new Promise((resolve, reject) => {
            db.serialize(() => {
                db.run('BEGIN TRANSACTION');
                
                // 1. Insert Procurement Record
                const stmt = db.prepare(`
                    INSERT INTO stock_procurements (product_id, variant_name, quantity, purchase_price, supplier, purchase_date)
                    VALUES (?, ?, ?, ?, ?, ?)
                `);
                
                stmt.run(data.product_id, data.variant_name || null, data.quantity, data.purchase_price, data.supplier, data.purchase_date || new Date().toISOString(), function(err) {
                    if (err) {
                        db.run('ROLLBACK');
                        return reject(err);
                    }
                    
                    const procurementId = this.lastID;

                    // 2. Update Product/Variant Stock
                    db.get('SELECT stock_quantity, variants FROM intelligent_product_catalog WHERE id = ?', [data.product_id], (err, product) => {
                        if (err || !product) {
                            db.run('ROLLBACK');
                            return reject(err || new Error('Product not found'));
                        }

                        let updateQuery = '';
                        let params = [];

                        if (data.variant_name && product.variants) {
                            let variantsObj = parseJson(product.variants);
                            let items = variantsObj.items || [];
                            let updated = false;
                            
                            items = items.map(v => {
                                const dbVName = String(v.name || v.value || v.type || '').trim().toLowerCase();
                                const inputVName = String(data.variant_name).trim().toLowerCase();
                                const altVName = (String(v.type || '') + ': ' + String(v.value || '')).trim().toLowerCase();

                                if (dbVName === inputVName || altVName === inputVName || String(v.value || '').trim().toLowerCase() === inputVName || String(v.type || '').trim().toLowerCase() === inputVName) {
                                    const oldVStock = parseFloat(v.stock) || 0;
                                    v.stock = oldVStock + parseFloat(data.quantity);
                                    updated = true;
                                    const logMsg = `[Procurement Log] Single Entry - Match Found: "${v.name || v.type || v.value}" (${oldVStock} -> ${v.stock})`;
                                    if (global.io) global.io.emit('procurement_log', logMsg);
                                    console.log(logMsg);
                                }
                                return v;
                            });

                            if (!updated) {
                                const availNames = items.map(v => `(Name: "${v.name}", Type: "${v.type}", Value: "${v.value}")`).join(', ');
                                const logMsg = `[Procurement Log] ❌ NO MATCH for "${data.variant_name}". Available in DB: [${availNames}]`;
                                if (global.io) global.io.emit('procurement_log', logMsg);
                                console.warn(logMsg);
                            }

                            if (updated) {
                                variantsObj.items = items;
                                // Recalculate global stock from variants to prevent drift
                                const totalFromVariants = items.reduce((sum, v) => sum + (parseFloat(v.stock) || 0), 0);
                                updateQuery = 'UPDATE intelligent_product_catalog SET stock_quantity = ?, variants = ? WHERE id = ?';
                                params = [totalFromVariants, JSON.stringify(variantsObj), data.product_id];
                            }
                        }

                        if (!updateQuery) {
                            updateQuery = 'UPDATE intelligent_product_catalog SET stock_quantity = stock_quantity + ? WHERE id = ?';
                            params = [data.quantity, data.product_id];
                        }

                        // B-2: label the stock movement the catalog trigger records (same transaction)

                        db.run("SELECT set_config('app.stock_movement', 'purchase', true), set_config('app.stock_reason', 'procurement', true)");

                        db.run(updateQuery, params, (err) => {
                            if (err) {
                                db.run('ROLLBACK');
                                return reject(err);
                            }
                            commitThen(() => resolve({ id: procurementId }), reject);
                        });
                    });
                });
                stmt.finalize();
            });
        });
    },

    addProcurementsBatch: ({ items, expenses = [], payment = null } = {}) => {
        return new Promise((resolve, reject) => {
            db.serialize(() => {
                db.run('BEGIN TRANSACTION');

                const totalProductCost = items.reduce((acc, i) => acc + (parseFloat(i.quantity) * parseFloat(i.purchase_price)), 0);
                const supplierPaidExpenses = (expenses || []).filter(e => e.paid_by === 'supplier').reduce((acc, e) => acc + (parseFloat(e.amount) || 0), 0);
                const selfPaidExpenses = (expenses || []).filter(e => e.paid_by === 'self');
                
                const totalSupplierCredit = totalProductCost + supplierPaidExpenses;
                const supplierName = items[0].supplier;
                const date = items[0].purchase_date || new Date().toISOString();

                // 1. Get or Create Supplier
                db.get('SELECT id FROM suppliers WHERE name = ?', [supplierName], (err, sRow) => {
                    if (err) { db.run('ROLLBACK'); return reject(err); }

                    const getSupplierId = () => {
                        return new Promise((resS) => {
                            if (sRow) resS(sRow.id);
                            else {
                                db.run('INSERT INTO suppliers (name) VALUES (?)', [supplierName], function (err) {
                                    if (err) { db.run('ROLLBACK'); reject(err); }
                                    else resS(this.lastID);
                                });
                            }
                        });
                    };

                    getSupplierId().then(supplierId => {
                        const batchId = `BATCH-${Date.now()}`;

                        // 2. Add Purchase Ledger Entry
                        const ledgerNote = `Batch Procurement: ${items.length} items` + (supplierPaidExpenses > 0 ? ` + ${supplierPaidExpenses} Logistic Cost` : '');
                        db.run(`
                            INSERT INTO supplier_ledger (supplier_id, type, amount, reference_id, note, date)
                            VALUES (?, 'purchase', ?, ?, ?, ?)
                        `, [supplierId, totalSupplierCredit, batchId, ledgerNote, date], function (err) {
                            if (err) { db.run('ROLLBACK'); return reject(err); }

                            // 2.1 Spot Payment if any
                            const recordSpotPayment = () => {
                                return new Promise((resP) => {
                                    if (!payment || !payment.amount || parseFloat(payment.amount) <= 0) return resP();
                                    db.run(`
                                        INSERT INTO supplier_ledger (supplier_id, type, amount, reference_id, note, date)
                                        VALUES (?, 'payment', ?, ?, ?, ?)
                                    `, [supplierId, parseFloat(payment.amount), batchId, payment.note || 'Spot Payment', date], (err) => {
                                        if (err) { db.run('ROLLBACK'); reject(err); }
                                        else resP();
                                    });
                                });
                            };

                            recordSpotPayment().then(() => {
                                // Calculate Landing Cost proportions
                                const totalBatchValue = items.reduce((acc, item) => acc + (parseFloat(item.quantity) * parseFloat(item.purchase_price)), 0);
                                const totalExpenses = (expenses || []).reduce((acc, exp) => acc + (parseFloat(exp.amount) || 0), 0);

                                // 3. Process Individual Items
                                const processItem = (index) => {
                                    if (index === items.length) {
                                        return commitThen(() => {
                                            console.log(`[BatchProcurement] TRANSACTION COMMITTED. Total items processed: ${items.length}`);
                                            if (global.io) global.io.emit('intelligent_products_changed');
                                            resolve({ success: true, count: items.length, batchId });
                                        }, reject);
                                    }

                                    const data = items[index];
                                    const itemQty = parseFloat(data.quantity);
                                    const itemPrice = parseFloat(data.purchase_price);
                                    const itemValue = itemQty * itemPrice;
                                    
                                    // Proportional expense distribution (International Standard)
                                    const expenseShare = totalBatchValue > 0 ? (itemValue / totalBatchValue) * totalExpenses : (totalExpenses / items.length);
                                    const unitLandedCost = (itemValue + expenseShare) / itemQty;

                                    db.run(`
                                        INSERT INTO stock_procurements (product_id, variant_name, quantity, purchase_price, landed_cost, supplier, purchase_date, batch_id)
                                        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                                    `, [data.product_id, data.variant_name || null, data.quantity, data.purchase_price, unitLandedCost, supplierName, date, batchId], function (err) {
                                        if (err) { db.run('ROLLBACK'); return reject(err); }

                                        // Update Stock & Landed Cost
                                        db.get('SELECT stock_quantity, variants FROM intelligent_product_catalog WHERE id = ?', [data.product_id], (err, product) => {
                                            if (err || !product) { db.run('ROLLBACK'); return reject(err || new Error('Product not found: ' + data.product_id)); }

                                            let updateQuery = '';
                                            let params = [];
                                            let finalStock = (parseFloat(product.stock_quantity) || 0) + itemQty;

                                            console.log(`[BatchProcurement] Item ${index + 1}: Processing product ${data.product_id}`);
                                            console.log(`[BatchProcurement] Input Variant: "${data.variant_name}", Qty: ${itemQty}`);

                                            if (data.variant_name && product.variants) {
                                                try {
                                                    let variantsObj = parseJson(product.variants);
                                                    let vItems = Array.isArray(variantsObj) ? variantsObj : (variantsObj.items || []);
                                                    let matched = false;

                                                    console.log(`[BatchProcurement] Found ${vItems.length} variants in DB for this product.`);

                                                    vItems = vItems.map(v => {
                                                        const dbVName = String(v.name || v.value || v.type || '').trim().toLowerCase();
                                                        const inputVName = String(data.variant_name).trim().toLowerCase();
                                                        const altVName = (String(v.type || '') + ': ' + String(v.value || '')).trim().toLowerCase();

                                                        if (dbVName === inputVName || altVName === inputVName || String(v.value || '').trim().toLowerCase() === inputVName || String(v.type || '').trim().toLowerCase() === inputVName) {
                                                            const oldVStock = parseFloat(v.stock) || 0;
                                                            v.stock = oldVStock + itemQty;
                                                            matched = true;
                                                            const logMsg = `[Procurement Log] Batch Entry - Match Found: "${v.name || v.type || v.value}": ${oldVStock} -> ${v.stock}`;
                                                            if (global.io) global.io.emit('procurement_log', logMsg);
                                                            console.log(logMsg);
                                                        }
                                                        return v;
                                                    });

                                                    if (matched) {
                                                        if (Array.isArray(variantsObj)) variantsObj = vItems; else variantsObj.items = vItems;
                                                        const newVariantsStr = JSON.stringify(variantsObj);
                                                        
                                                        // Recalculate total from variants to be 100% sure
                                                        finalStock = vItems.reduce((sum, v) => sum + (parseFloat(v.stock) || 0), 0);
                                                        
                                                        updateQuery = `UPDATE intelligent_product_catalog SET stock_quantity = ?, variants = ?, purchase_price = ?, landed_cost = ? WHERE id = ?`;
                                                        params = [finalStock, newVariantsStr, itemPrice, unitLandedCost, data.product_id];
                                                        console.log(`[BatchProcurement] SYNC: Recalculated total stock from variants: ${finalStock}`);
                                                    } else {
                                                        const availNames = vItems.map(v => `(Name: "${v.name}", Type: "${v.type}", Value: "${v.value}")`).join(', ');
                                                        const logMsg = `[Procurement Log] ❌ BATCH NO MATCH for "${data.variant_name}". Available in DB: [${availNames}]`;
                                                        if (global.io) global.io.emit('procurement_log', logMsg);
                                                        console.warn(logMsg);
                                                    }
                                                } catch (e) { 
                                                    console.error("[BatchProcurement] Variant parse error", e); 
                                                }
                                            }

                                            if (!updateQuery) {
                                                updateQuery = `UPDATE intelligent_product_catalog SET stock_quantity = ?, purchase_price = ?, landed_cost = ? WHERE id = ?`;
                                                params = [finalStock, itemPrice, unitLandedCost, data.product_id];
                                                console.log(`[BatchProcurement] GLOBAL UPDATE ONLY: New stock: ${finalStock}`);
                                            }

                                            // B-2: label the stock movement the catalog trigger records (same transaction)

                                            db.run("SELECT set_config('app.stock_movement', 'purchase', true), set_config('app.stock_reason', 'procurement', true)");

                                            db.run(updateQuery, params, (err) => {
                                                if (err) { 
                                                    console.error("[BatchProcurement] DB Update Error", err);
                                                    db.run('ROLLBACK'); 
                                                    return reject(err); 
                                                }
                                                processItem(index + 1);
                                            });
                                        });
                                    });
                                };

                                // 2.2 Add ALL Batch Expenses to 'expenses' table for Manifest visibility
                                const processBatchExpenses = (eIndex) => {
                                    if (!expenses || eIndex === expenses.length) return processItem(0);

                                    const exp = expenses[eIndex];
                                    // Map 'purpose' to 'category' and 'paid_by' info to description for better tracking
                                    const metaDesc = `Batch Logistics: ${exp.purpose} (${batchId}) [Paid by ${exp.paid_by}]`;
                                    
                                    db.run(`
                                        INSERT INTO expenses (category, amount, description, type, reference_id, expense_date, paid_by)
                                        VALUES (?, ?, ?, 'landed_logistics', ?, ?, ?)
                                    `, [exp.purpose || 'Logistics', exp.amount, metaDesc, batchId, date, exp.paid_by || 'self'], (err) => {
                                        if (err) { db.run('ROLLBACK'); return reject(err); }
                                        processBatchExpenses(eIndex + 1);
                                    });
                                };

                                // Trigger the single processing chain: Expenses -> Items -> Commit
                                processBatchExpenses(0);
                            });
                        });
                    });
                });
            });
        });
    },

    getSupplierBatches: (supplierId) => {
        return new Promise((resolve, reject) => {
            const query = `
                SELECT 
                    reference_id,
                    MAX(date) as date,
                    MAX(note) as note,
                    SUM(CASE WHEN type = 'purchase' THEN amount ELSE 0 END) as total_due,
                    SUM(CASE WHEN type = 'payment' THEN amount ELSE 0 END) as total_paid
                FROM supplier_ledger
                WHERE supplier_id = ? AND reference_id LIKE 'BATCH-%'
                GROUP BY reference_id
                HAVING total_due > total_paid
                ORDER BY date DESC
            `;
            db.all(query, [supplierId], (err, rows) => {
                if (err) reject(err);
                else {
                    const batches = rows.map(r => ({
                        ...r,
                        balance: r.total_due - r.total_paid
                    }));
                    resolve(batches);
                }
            });
        });
    },

    getLastPurchasePrice: (productId, variantName) => {
        return new Promise((resolve, reject) => {
            const query = `
                SELECT purchase_price 
                FROM stock_procurements 
                WHERE product_id = ? AND (variant_name = ? OR (variant_name IS NULL AND ? IS NULL))
                ORDER BY purchase_date DESC, id DESC LIMIT 1
            `;
            db.get(query, [productId, variantName, variantName], (err, row) => {
                if (err) reject(err);
                else resolve(row ? row.purchase_price : null);
            });
        });
    },

    getFinanceOverview: (startDate = null, endDate = null) => {
        return new Promise((resolve, reject) => {
            const dateFilter = startDate && endDate ? `AND created_at BETWEEN '${startDate} 00:00:00' AND '${endDate} 23:59:59'` : '';
            const expenseDateFilter = startDate && endDate ? `AND expense_date BETWEEN '${startDate}' AND '${endDate}'` : '';
            const purchaseDateFilter = startDate && endDate ? `AND purchase_date BETWEEN '${startDate}' AND '${endDate}'` : '';

            // 1. Get Revenue & Order Items (Filtered by date)
            db.all(`SELECT items, total_amount, amount_paid, payment_status, status FROM orders WHERE status != 'cancelled' ${dateFilter}`, (err, orders) => {
                if (err) return reject(err);

                // 2. Get Average Cost map for all products/variants (ALL TIME - to reflect true COGS)
                db.all(`
                    SELECT 
                        product_id, 
                        variant_name, 
                        SUM(quantity * purchase_price) as total_purchase, 
                        SUM(quantity * landed_cost) as total_landed,
                        SUM(quantity) as total_qty
                    FROM stock_procurements
                    GROUP BY product_id, variant_name
                `, (err, costs) => {
                    if (err) return reject(err);

                    const costMap = {};
                    costs.forEach(c => {
                        const key = `${c.product_id}:${c.variant_name || 'base'}`;
                        const bestCost = (parseFloat(c.total_landed) || 0) > 0 ? c.total_landed : c.total_purchase;
                        costMap[key] = c.total_qty > 0 ? (bestCost / c.total_qty) : 0;
                    });

                    // 3. Get total expenses (Filtered by date, EXCLUDE landed_logistics)
                    db.get(`SELECT SUM(amount) as total FROM expenses WHERE type != 'landed_logistics' ${expenseDateFilter}`, (err, expenseData) => {
                        if (err) return reject(err);

                        // 3.1 Sustainability Calculation: Get Average All-Time Burn Rate
                        db.get("SELECT SUM(amount) as allTimeExpenses, MIN(expense_date) as firstDate FROM expenses WHERE type != 'landed_logistics'", (err, burner) => {
                            if (err) return reject(err);

                            // 4. Get Current Inventory Assets (Physical Stock Value - ALWAYS CURRENT)
                            db.get("SELECT SUM(stock_quantity * landed_cost) as totalValue, SUM(stock_quantity) as totalQty FROM intelligent_product_catalog WHERE stock_quantity > 0", (err, invData) => {
                                if (err) return reject(err);

                                // 5. Get Monthly/Period Spend Audit (Base vs Landed Spend)
                                db.get(`
                                    SELECT 
                                        SUM(quantity * purchase_price) as baseSpend, 
                                        SUM(quantity * landed_cost) as landedSpend
                                    FROM stock_procurements 
                                    WHERE 1=1 ${purchaseDateFilter}
                                `, (err, auditData) => {
                                    if (err) return reject(err);

                                    let totalRevenue = 0;
                                    let realizedCash = 0;
                                    let totalCOGS = 0;

                                    orders.forEach(order => {
                                        let amt = parseFloat(order.total_amount?.toString().replace(/[^0-9.]/g, '')) || 0;
                                        let paid = parseFloat(order.amount_paid) || 0;
                                        totalRevenue += amt;
                                        realizedCash += paid;

                                        try {
                                            const items = parseJson(order.items, []);
                                            items.forEach(item => {
                                                const variantKey = item.variant ? `${item.product_id}:${item.variant}` : `${item.product_id}:base`;
                                                const avgCost = costMap[variantKey] || costMap[`${item.product_id}:base`] || 0;
                                                totalCOGS += (avgCost * (item.quantity || 1));
                                            });
                                        } catch (e) { console.error("Order items parse error", e); }
                                    });

                                    const totalExpenses = expenseData.total || 0;
                                    const grossProfit = totalRevenue - totalCOGS;
                                    const netProfit = grossProfit - totalExpenses;

                                    // Tax Liability (Assuming 15% on Net Profit if positive)
                                    const taxLiability = netProfit > 0 ? (netProfit * 0.15) : 0;

                                    // Runway Logic
                                    let burnRate = 0;
                                    if (burner.firstDate) {
                                        const days = Math.max(1, (new Date().getTime() - new Date(burner.firstDate).getTime()) / (1000 * 3600 * 24));
                                        burnRate = (burner.allTimeExpenses || 0) / days;
                                    }

                                    resolve({
                                        totalRevenue,
                                        realizedCash,
                                        totalCOGS,
                                        grossProfit,
                                        totalExpenses,
                                        netProfit,
                                        taxLiability,
                                        burnRate,
                                        inventoryValue: invData.totalValue || 0,
                                        totalStockItems: invData.totalQty || 0,
                                        periodBaseSpend: auditData.baseSpend || 0,
                                        periodLandedSpend: auditData.landedSpend || 0,
                                        orderCount: orders.length
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    },

    getSuppliers: () => {
        return new Promise((resolve, reject) => {
            const query = `
                SELECT 
                    s.*,
                    COALESCE((SELECT SUM(amount) FROM supplier_ledger WHERE supplier_id = s.id AND type = 'purchase'), 0) as total_purchased,
                    COALESCE((SELECT SUM(amount) FROM supplier_ledger WHERE supplier_id = s.id AND type = 'payment'), 0) as total_paid
                FROM suppliers s
                ORDER BY s.name ASC
            `;
            db.all(query, (err, rows) => {
                if (err) reject(err);
                else {
                    const suppliers = rows.map(r => ({
                        ...r,
                        balance: r.total_purchased - r.total_paid
                    }));
                    resolve(suppliers);
                }
            });
        });
    },

    getSupplierLedger: (supplierId) => {
        return new Promise((resolve, reject) => {
            db.all('SELECT * FROM supplier_ledger WHERE supplier_id = ? ORDER BY date DESC, id DESC', [supplierId], (err, rows) => {
                if (err) reject(err); else resolve(rows);
            });
        });
    },

    addSupplierPayment: (data) => {
        return new Promise((resolve, reject) => {
            const stmt = db.prepare('INSERT INTO supplier_ledger (supplier_id, type, amount, reference_id, note, date) VALUES (?, "payment", ?, ?, ?, ?)');
            stmt.run(
                data.supplier_id, 
                data.amount, 
                data.reference_id || `PAY-${Date.now()}`, 
                data.note || 'Manual Payment', 
                data.date || new Date().toISOString(), 
                function(err) {
                    if (err) reject(err); else resolve({ id: this.lastID });
                }
            );
            stmt.finalize();
        });
    },

    addSupplier: (data) => {
        return new Promise((resolve, reject) => {
            const stmt = db.prepare('INSERT INTO suppliers (name, phone, address) VALUES (?, ?, ?)');
            stmt.run(data.name, data.phone || null, data.address || null, function(err) {
                if (err) reject(err); else resolve({ id: this.lastID });
            });
            stmt.finalize();
        });
    },

    getExpenses: (startDate = null, endDate = null) => {
        return new Promise((resolve, reject) => {
            const dateFilter = startDate && endDate ? `WHERE expense_date BETWEEN '${startDate}' AND '${endDate}'` : '';
            db.all(`SELECT * FROM expenses ${dateFilter} ORDER BY expense_date DESC`, [], (err, rows) => {
                if (err) reject(err); else resolve(rows);
            });
        });
    },

    getBatchExpenses: (batchId) => {
        return new Promise((resolve, reject) => {
            db.all(`SELECT * FROM expenses WHERE reference_id = ? ORDER BY expense_date DESC`, [batchId], (err, rows) => {
                if (err) reject(err); else resolve(rows);
            });
        });
    },

    addExpense: (data) => {
        return new Promise((resolve, reject) => {
            const stmt = db.prepare('INSERT INTO expenses (category, amount, description, type, reference_id, expense_date) VALUES (?, ?, ?, ?, ?, ?)');
            stmt.run(
                data.category, 
                data.amount, 
                data.description, 
                data.type || 'indirect', 
                data.reference_id || null, 
                data.date || new Date().toISOString(),
                function(err) {
                    if (err) reject(err); else resolve({ id: this.lastID });
                }
            );
            stmt.finalize();
        });
    },

    deleteExpense: (id) => {
        return new Promise((resolve, reject) => {
            db.run('DELETE FROM expenses WHERE id = ?', [id], (err) => {
                if (err) reject(err); else resolve({ success: true });
            });
        });
    },

    recalculateCustomerLTV: ordersRepo.recalculateCustomerLTV,

    // ── Semantic Caching ──────────────────────────────────────────────────────────
    getCatalogVersionHash: semanticCacheRepo.getCatalogVersionHash,

    getCachedAIResponse: semanticCacheRepo.getCachedAIResponse,

    getRecentCachedAIResponses: semanticCacheRepo.getRecentCachedAIResponses,

    saveCachedAIResponse: semanticCacheRepo.saveCachedAIResponse,

    invalidateProductCache: semanticCacheRepo.invalidateProductCache,

    invalidateTenantCache: semanticCacheRepo.invalidateTenantCache,

    incrementCacheHit: semanticCacheRepo.incrementCacheHit,

    getCacheClusters: semanticCacheRepo.getCacheClusters,

    updateCacheResponse: semanticCacheRepo.updateCacheResponse,

    reassignCacheIntent: semanticCacheRepo.reassignCacheIntent,

    deleteCacheItem: semanticCacheRepo.deleteCacheItem,

    getCacheAnalytics: semanticCacheRepo.getCacheAnalytics,

    getUnrepliedIncomingMessages: aiQueueRepo.getUnrepliedIncomingMessages,

    isAIRetryQueuedForNumber: aiQueueRepo.isAIRetryQueuedForNumber,

    db: db
};

module.exports = dbUtils;
