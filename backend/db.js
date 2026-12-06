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
const financeRepo = require('./core/repositories/finance');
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

    getProcurements: financeRepo.getProcurements,

    getProcurementBatches: financeRepo.getProcurementBatches,

    addProcurement: financeRepo.addProcurement,

    addProcurementsBatch: financeRepo.addProcurementsBatch,

    getSupplierBatches: financeRepo.getSupplierBatches,

    getLastPurchasePrice: financeRepo.getLastPurchasePrice,

    getFinanceOverview: financeRepo.getFinanceOverview,

    getSuppliers: financeRepo.getSuppliers,

    getSupplierLedger: financeRepo.getSupplierLedger,

    addSupplierPayment: financeRepo.addSupplierPayment,

    addSupplier: financeRepo.addSupplier,

    getExpenses: financeRepo.getExpenses,

    getBatchExpenses: financeRepo.getBatchExpenses,

    addExpense: financeRepo.addExpense,

    deleteExpense: financeRepo.deleteExpense,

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
