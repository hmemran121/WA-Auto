/**
 * route-permissions.js — which permission each HTTP route needs (Phase A-3).
 *
 * Default deny: a request under /api (or a legacy alias) that matches no rule is rejected with 403.
 * tests/integration/route_permissions.test.js fails if any registered route has no rule, so a new
 * route cannot ship unprotected by accident.
 *
 * Rule fields:
 *   methods  array of HTTP methods, or '*'
 *   path     Express-style template (':param' matches one segment, a trailing '/**' matches the rest)
 *   public   true  -> no authentication at all (login/refresh/logout only)
 *   self     true  -> authentication required; the router performs its own finer checks
 *   any      list of permissions; the user needs at least one
 * First matching rule wins, so specific rules come before broad ones.
 */
'use strict';

const { hasPermission } = require('./permissions');

const R = (methods, path, spec) => ({ methods, path, ...spec });
const GET = ['GET'];
const WRITE = ['POST', 'PUT', 'PATCH', 'DELETE'];
const ALL = '*';
const any = (...perms) => ({ any: perms });

const RULES = [
    // ── Auth / platform ───────────────────────────────────────────────────────────────────
    R(['POST'], '/api/v1/auth/login', { public: true }),
    R(['POST'], '/api/v1/auth/refresh', { public: true }),
    R(['POST'], '/api/v1/auth/logout', { public: true }),
    R(GET, '/api/v1/auth/me', { self: true }),
    R(['POST'], '/api/v1/auth/register-staff', { self: true }), // staff.manage + assignable roles inside
    R(ALL, '/api/v1/admin/**', { self: true }),                  // requireRole('superadmin') inside
    R(GET, '/api/v1/plugins', any('plugins.view')),
    R(GET, '/api/v1/plugins/active', any('plugins.view')),
    R(['POST'], '/api/v1/plugins/:id/toggle', any('plugins.manage')),
    R(GET, '/api/system/status', any('dashboard.view')),

    // ── Fish business module ─────────────────────────────────────────────────────────────
    R(GET, '/api/v1/fish/catalog', any('catalog.view')),
    R(['POST'], '/api/v1/fish/catalog/add', any('catalog.manage')),
    R(['DELETE'], '/api/v1/fish/catalog/:id', any('catalog.manage')),
    R(['PUT'], '/api/v1/fish/catalog/rates', any('catalog.manage')),
    R(['POST'], '/api/v1/fish/calculate', any('catalog.view')),
    R(['POST'], '/api/v1/fish/calculate-hybrid', any('catalog.view')),
    R(['POST'], '/api/v1/fish/rate-sheet/generate', any('catalog.view')),
    R(['POST'], '/api/v1/fish/rate-sheet/save-template', any('templates.manage')),
    R(GET, '/api/v1/fish/customers/search', any('contacts.view')),
    R(['POST'], '/api/v1/fish/orders/create', any('orders.create')),
    R(['POST'], '/api/v1/fish/orders/send-memo', any('orders.manage')),
    R(GET, '/api/v1/fish/dues', any('ledger.view')),
    R(['POST'], '/api/v1/fish/dues/send-reminder', any('payment.collect')),

    // ── OMS ───────────────────────────────────────────────────────────────────────────────
    R(['PATCH'], '/api/oms/orders/:id/payment', any('payment.collect')),
    R(GET, '/api/oms/orders/**', any('orders.view')),
    R(GET, '/api/oms/orders', any('orders.view')),
    R(GET, '/api/oms/customers/:number/active-orders', any('orders.view')),
    R(['POST'], '/api/oms/orders', any('orders.create')),
    R(['PATCH'], '/api/oms/orders/:id/status', any('orders.manage')),
    R(['POST'], '/api/oms/orders/:id/confirm-draft', any('orders.manage')),
    R(['PATCH'], '/api/oms/orders/:id/verify', any('orders.manage')),
    R(['PATCH'], '/api/oms/orders/:id/manifest', any('orders.manage')),
    R(['PATCH'], '/api/oms/orders/:id/meta', any('orders.manage')),
    R(['POST'], '/api/oms/orders/:id/send-memo', any('orders.manage')),

    // ── AI Brain: orders, money, catalog (before the broad /api/ai-brain rule) ──────────
    R(GET, '/api/ai-brain/orders', any('orders.view')),
    R(['POST'], '/api/ai-brain/orders', any('orders.create')),
    R(['PATCH'], '/api/ai-brain/orders/:id/payment', any('payment.collect')),
    R(GET, '/api/ai-brain/expenses', any('finance.view')),
    R(WRITE, '/api/ai-brain/expenses/**', any('finance.manage')),
    R(WRITE, '/api/ai-brain/expenses', any('finance.manage')),
    R(GET, '/api/ai-brain/finance-overview', any('finance.view')),
    R(GET, '/api/ai-brain/finance/overview', any('finance.view')),
    R(ALL, '/api/ai-brain/procurements/**', any('purchases.manage')),
    R(ALL, '/api/ai-brain/procurements', any('purchases.manage')),
    R(ALL, '/api/ai-brain/procurement-batches', any('purchases.manage')),
    R(ALL, '/api/ai-brain/suppliers/**', any('suppliers.manage')),
    R(ALL, '/api/ai-brain/suppliers', any('suppliers.manage')),
    R(GET, '/api/ai-brain/categories', any('catalog.view')),
    R(WRITE, '/api/ai-brain/categories/**', any('catalog.manage')),
    R(WRITE, '/api/ai-brain/categories', any('catalog.manage')),
    R(GET, '/api/ai-brain/products', any('catalog.view')),
    R(GET, '/api/ai-brain/products/back-order-count', any('catalog.view')),
    R(WRITE, '/api/ai-brain/products/**', any('catalog.manage')),
    R(WRITE, '/api/ai-brain/products', any('catalog.manage')),
    R(ALL, '/api/ai-brain/configs/**', any('ai.config')),
    R(ALL, '/api/ai-brain/configs', any('ai.config')),
    R(ALL, '/api/ai-brain/**', any('ai.brain')),
    R(['POST'], '/api/ai/generate', any('campaign.run', 'templates.manage')),
    R(ALL, '/api/ai/**', any('ai.brain')),
    R(ALL, '/api/intelligent-intents/**', any('ai.brain')),
    R(ALL, '/api/intelligent-intents', any('ai.brain')),

    // ── Campaigns, analytics, templates, settings ───────────────────────────────────────
    R(GET, '/api/analytics/**', any('campaign.view')),
    R(GET, '/api/campaigns/**', any('campaign.view')),
    R(GET, '/api/campaigns', any('campaign.view')),
    R(GET, '/api/send-blocklist', any('campaign.view')),
    R(WRITE, '/api/send-blocklist/**', any('campaign.run')),
    R(WRITE, '/api/send-blocklist', any('campaign.run')),
    R(GET, '/api/campaign-policy', any('settings.view', 'campaign.view')),
    R(GET, '/api/campaign-queue', any('campaign.view')),
    R(['PUT'], '/api/campaign-policy', any('settings.manage')),
    R(GET, '/api/followup-sequences/**', any('campaign.view')),
    R(GET, '/api/followup-sequences', any('campaign.view')),
    R(WRITE, '/api/followup-sequences/**', any('campaign.run')),
    R(WRITE, '/api/followup-sequences', any('campaign.run')),
    R(WRITE, '/api/campaigns/**', any('campaign.run')),
    R(['PATCH'], '/api/processes/:id/**', any('campaign.run', 'ai.brain')),
    R(['POST'], '/api/templates/:id/record-usage', any('templates.view')),
    R(GET, '/api/templates/**', any('templates.view')),
    R(GET, '/api/templates', any('templates.view')),
    R(WRITE, '/api/templates/**', any('templates.manage')),
    R(WRITE, '/api/templates', any('templates.manage')),
    R(GET, '/api/settings', any('settings.view')),
    R(GET, '/api/wa-sources', any('settings.view')),
    R(GET, '/api/conversations', any('chat.view')),
    R(['POST'], '/api/conversations/:key/read', any('chat.view')),
    // Team inbox (Phase 2): staff take/give up chats; chat.assign is checked inside for others
    R(GET, '/api/chat/agents', any('chat.view')),
    R(['PUT'], '/api/conversations/:key/assign', any('chat.send')),
    R(GET, '/api/conversations/:key/notes', any('chat.view')),
    R(['POST'], '/api/conversations/:key/notes', any('chat.send')),
    R(['DELETE'], '/api/chat-notes/:id', any('chat.send')),
    R(['PUT'], '/api/conversations/:key/snooze', any('chat.send')),
    // Saved inbox filters (Phase 4): team filters need chat.assign, checked inside
    R(GET, '/api/chat-views', any('chat.view')),
    R(['POST'], '/api/chat-views/preview', any('chat.view')),
    R(['POST'], '/api/chat-views', any('chat.view')),
    R(['PUT', 'DELETE'], '/api/chat-views/:id', any('chat.view')),
    R(['PUT'], '/api/chat-views-order', any('chat.view')),
    R(['PUT'], '/api/chat-views-prefs', any('chat.view')),
    R(GET, '/api/reports/chat-sla', any('chat.assign')),
    R(GET, '/api/push/public-key', any('chat.view')),
    R(['POST'], '/api/push/subscribe', any('chat.view')),
    R(['POST'], '/api/push/unsubscribe', any('chat.view')),
    // Chat AI (Phase 3), on demand
    R(['POST'], '/api/conversations/:key/ai/suggest', any('chat.send')),
    R(GET, '/api/conversations/:key/ai/summary', any('chat.view')),
    R(['POST'], '/api/conversations/:key/ai/summary', any('chat.view')),
    R(['POST'], '/api/conversations/:key/ai/order-draft', any('orders.create')),
    R(WRITE, '/api/wa-sources/**', any('settings.manage')),
    R(['POST'], '/api/settings', any('settings.manage')),
    R(GET, '/api/settings/scheduler', any('settings.view')),
    R(['PATCH'], '/api/settings/scheduler', any('settings.manage')),

    // ── Inbox, messages, uploads ──────────────────────────────────────────────────────────
    R(['POST'], '/api/send-message', any('chat.send')),
    R(['POST'], '/send-message', any('chat.send')),
    R(['POST'], '/api/upload', any('chat.send', 'templates.manage', 'catalog.manage', 'purchases.manage')),
    R(['POST'], '/upload', any('chat.send', 'templates.manage', 'catalog.manage', 'purchases.manage')),
    R(GET, '/api/location', any('chat.send')),
    R(GET, '/api/whatsapp/chats', any('chat.view')),
    R(GET, '/api/messages', any('chat.view')),
    R(GET, '/api/messages/search', any('chat.view')),
    R(['POST'], '/api/messages/:id/transcribe', any('chat.view')),
    R(GET, '/messages', any('chat.view')),
    R(['POST'], '/api/messages/:id/download-media', any('chat.view')),
    R(['POST'], '/api/messages/template-send-groups', any('campaign.run')),
    R(['POST'], '/api/messages/delete-candidates/preview', any('messages.delete')),
    R(['POST'], '/api/messages/bulk-delete', any('messages.delete')),
    R(['DELETE'], '/api/messages/:id', any('messages.delete')),

    // ── Contacts & groups ────────────────────────────────────────────────────────────────
    R(GET, '/api/customers/ai-status/:number', any('chat.view')),
    R(['POST'], '/api/customers/toggle-ai', any('chat.send')),
    R(GET, '/api/customers', any('contacts.view')),
    R(GET, '/customers', any('contacts.view')),
    R(['POST', 'PUT'], '/api/customers', any('contacts.edit')),
    R(['POST', 'PUT'], '/customers', any('contacts.edit')),
    R(GET, '/api/contacts/financial-dna/:number', any('ledger.view')),
    R(GET, '/api/contacts/financial-ledger/:number', any('ledger.view')),
    R(GET, '/api/contacts/**', any('contacts.view')),
    R(['POST'], '/api/contacts/merge', any('contacts.delete')),
    R(['POST'], '/api/contacts/bulk-delete', any('contacts.delete')),
    R(['POST'], '/api/contacts/bulk', any('contacts.delete')),
    R(['DELETE'], '/api/contacts/:id', any('contacts.delete')),
    R(['PUT'], '/api/contacts/:id/tags', any('contacts.edit')),
    R(['PUT'], '/api/contacts/:id/score', any('contacts.edit')),
    R(['POST'], '/api/contacts/:number/addresses', any('contacts.edit')),
    R(['POST'], '/api/groups/:id/contacts/sync', any('whatsapp.manage')),
    R(GET, '/api/groups/**', any('contacts.view')),
    R(GET, '/api/groups', any('contacts.view')),
    R(WRITE, '/api/groups/**', any('contacts.edit')),
    R(WRITE, '/api/groups', any('contacts.edit')),
];

// Paths that go through the gate even though they are not under /api (legacy aliases).
const LEGACY_GATED_PREFIXES = ['/customers', '/messages', '/upload', '/send-message'];

const templateToRegex = (template) => {
    const body = template
        .replace(/\/$/, '')
        .split('/')
        .map((seg) => (seg === '**' ? '.+' : seg.startsWith(':') ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
        .join('/');
    return new RegExp(`^${body}/?$`);
};

const COMPILED = RULES.map((r) => ({ ...r, regex: templateToRegex(r.path) }));

// Fail fast on typos in permission names
for (const r of COMPILED) for (const p of r.any || []) hasPermission('superadmin', p);

const normalizePath = (p) => (p.length > 1 ? p.replace(/\/+$/, '') : p);

/** @returns {object|null} the first matching rule */
const findRule = (method, path) => {
    const m = String(method).toUpperCase();
    const p = normalizePath(path);
    return COMPILED.find((r) => (r.methods === '*' || r.methods.includes(m)) && r.regex.test(p)) || null;
};

/** Does this request path go through the access gate at all? */
const isGated = (path) =>
    path === '/api' || path.startsWith('/api/') ||
    LEGACY_GATED_PREFIXES.some((pre) => path === pre || path.startsWith(`${pre}/`));

module.exports = { RULES, findRule, isGated, normalizePath };
