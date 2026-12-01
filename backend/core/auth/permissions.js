/**
 * permissions.js — single source of truth for what each role may do (Phase A-3).
 *
 * Routes check capabilities (requirePermission('orders.create')), never role names, so a role's
 * scope changes here in one place. Role boundaries agreed for Fresh Flow BD (2026-11-27):
 *
 *   superadmin  everything, incl. AI API keys, system/plugin config, creating managers
 *   manager     daily operations: campaigns, catalog prices/stock, orders, finance, staff (operator/accountant)
 *   operator    inbox chat, contacts (view/add/edit), create & fulfil orders, view templates/catalog;
 *               small bargain discounts only (see DISCOUNT_CAP); no bulk campaigns, bulk deletes,
 *               price edits, supplier/profit finance or AI keys
 *               ledger.adjust (correcting recorded payments) is superadmin/manager only (A-8)
 *   accountant  payment collection, customer due ledger, purchases, suppliers, finance reports;
 *               no WhatsApp chat/campaigns, contact deletion or AI/system settings
 */
'use strict';

const PERMISSIONS = Object.freeze({
    // Workspace
    'dashboard.view': 'See dashboard counters and system status',
    'plugins.view': 'See installed extensions',
    'plugins.manage': 'Enable/disable extensions',
    'staff.manage': 'Create staff users',
    'settings.view': 'Read app/campaign settings',
    'settings.manage': 'Change app/campaign settings (delays, windows)',
    'whatsapp.manage': 'Connect/restart the WhatsApp session, sync contacts',
    // Inbox & contacts
    'chat.view': 'Read conversations and message history',
    'chat.send': 'Send WhatsApp messages and reactions',
    'chat.assign': 'Assign chats to other staff and manage everyone\'s chat notes',
    'messages.delete': 'Delete messages',
    'contacts.view': 'Read contacts, groups and profiles',
    'contacts.edit': 'Create/edit contacts, tags, addresses, group membership',
    'contacts.delete': 'Delete contacts, merge duplicates, bulk contact operations',
    // Campaigns & templates
    'templates.view': 'Read message templates',
    'templates.manage': 'Create/edit/delete templates',
    'campaign.view': 'See campaigns, history and analytics',
    'campaign.run': 'Run, schedule, pause, resume and cancel campaigns',
    // Catalog & AI
    'catalog.view': 'Read the product catalog',
    'catalog.manage': 'Create/edit/delete products, categories, prices and stock',
    'ai.brain': 'Manage AI knowledge, intents, cache, scraping and simulations',
    'ai.config': 'Manage AI provider API keys and failover configuration',
    // Orders & money
    'orders.view': 'Read orders, order history and debt chains',
    'orders.create': 'Create orders (incl. fish orders)',
    'orders.manage': 'Change order status, manifest, delivery details, send memos',
    'order.discount': 'Give discounts above the operator bargain cap',
    'payment.collect': 'Record customer payments',
    'ledger.adjust': 'Correct (lower/reverse) recorded payments, with a reason',
    'ledger.view': 'Read customer dues and financial ledgers',
    'purchases.manage': 'Record procurements / purchases',
    'suppliers.manage': 'Manage suppliers and supplier payments',
    'finance.view': 'Read finance overview, expenses and profit',
    'finance.manage': 'Record and delete expenses',
});

const ALL = Object.keys(PERMISSIONS);

const ROLE_PERMISSIONS = Object.freeze({
    superadmin: ALL,
    manager: ALL.filter((p) => !['ai.config', 'plugins.manage'].includes(p)),
    operator: [
        'dashboard.view', 'plugins.view', 'settings.view',
        'chat.view', 'chat.send',
        'contacts.view', 'contacts.edit',
        'templates.view',
        'catalog.view',
        'orders.view', 'orders.create', 'orders.manage',
    ],
    accountant: [
        'dashboard.view', 'plugins.view',
        'contacts.view',
        'catalog.view',
        'orders.view', 'payment.collect', 'ledger.view',
        'purchases.manage', 'suppliers.manage',
        'finance.view', 'finance.manage',
    ],
});

/** Operators (no `order.discount`) may give at most min(৳50, 2% of the items subtotal). */
const DISCOUNT_CAP = Object.freeze({ maxAmount: 50, maxPercent: 2 });

/** Roles each role may create through /api/v1/auth/register-staff. */
const ASSIGNABLE_ROLES = Object.freeze({
    superadmin: ['superadmin', 'manager', 'operator', 'accountant'],
    manager: ['operator', 'accountant'],
    operator: [],
    accountant: [],
});

const permissionsForRole = (role) => ROLE_PERMISSIONS[role] || [];

const hasPermission = (role, permission) => {
    if (!PERMISSIONS[permission]) throw new Error(`Unknown permission "${permission}"`);
    return permissionsForRole(role).includes(permission);
};

/** Largest discount allowed without `order.discount` for a given items subtotal. */
const maxBargainDiscount = (subtotal) => {
    const pct = (Math.max(0, Number(subtotal) || 0) * DISCOUNT_CAP.maxPercent) / 100;
    return Math.round(Math.min(DISCOUNT_CAP.maxAmount, pct) * 100) / 100;
};

/**
 * Discount guard for order creation. Returns null when allowed, otherwise an error message.
 * Users with `order.discount` may give any discount; others are capped by maxBargainDiscount().
 */
const checkDiscountAllowed = (role, discount, subtotal) => {
    const d = Number(discount) || 0;
    if (d < 0) return 'Discount cannot be negative.';
    if (d === 0 || hasPermission(role, 'order.discount')) return null;
    const cap = maxBargainDiscount(subtotal);
    if (d > cap) {
        return `Discount ৳${d} exceeds your limit of ৳${cap} (lower of ৳${DISCOUNT_CAP.maxAmount} or ${DISCOUNT_CAP.maxPercent}% of the items). Ask a manager to apply it.`;
    }
    return null;
};

module.exports = {
    checkDiscountAllowed,
    PERMISSIONS,
    ROLE_PERMISSIONS,
    ASSIGNABLE_ROLES,
    DISCOUNT_CAP,
    permissionsForRole,
    hasPermission,
    maxBargainDiscount,
};
