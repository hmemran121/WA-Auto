const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const { SOCKET_MAX_BUFFER_BYTES } = require('./core/messaging/media-limits');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const phoneFormatter = require('./utils/phoneFormatter');
const { parseJson } = require('./utils/json');
const multer = require('multer');
const aiService = require('./ai-service');
const { initScheduler, setCampaignPaused, setCampaignCancelled, getActiveExecutionState, updateCampaignDelay } = require('./scheduler');
const schedulerBus = require('./schedulerBus');
const CampaignService = require('./campaign-service');
const vectorService = require('./vector-service');
const { execSync } = require('child_process');
const crypto = require('crypto');
require('dotenv').config();

// Phase A-9: uncaught exception -> log and exit(1); PM2 restarts the hub (see fatal-handlers.js)
require('./core/process/fatal-handlers').installFatalHandlers('server.js');

// Configure Multer (Phase A-5 / C-8): MIME allowlist, size limit, server-generated filenames.
// The client's file name is kept only as display metadata, never as a path.
const {
    UPLOADS_DIR, ensureUploadsDir, resolveUploadPath, storedFilename, isAllowedUploadMime, isInlineSafe,
} = require('./utils/uploads');
const app = express();
const server = http.createServer(app);
// ── Socket.io (Phase A-4) ──────────────────────────────────────────────────────────────────
// Same-origin only: browsers connect through the Vite proxy (dev) or nginx (production).
// allowRequest rejects cross-site browser handshakes (cross-site WebSocket hijacking); the
// WhatsApp worker is a Node client (no Origin header) and authenticates with a service token.
const { socketAuthMiddleware } = require('./core/auth/auth-middleware');
const { isValidServiceToken } = require('./core/auth/service-token');
const { SERVICE_ROOM, CHAT_ROOM, enforceEventPolicy, emitToService, joinPermissionRooms, emitToChat } = require('./core/auth/socket-policy');
const chatActions = require('./core/messaging/chat-actions');
const chatWorkspace = require('./core/messaging/chat-workspace');
const chatAi = require('./core/messaging/chat-ai');
const chatViews = require('./core/messaging/chat-views');
const chatSla = require('./core/messaging/chat-sla');
const webPush = require('./core/notify/web-push');
const messageStore = require('./core/messaging/message-store');
const paymentService = require('./core/payments/payment-service');
const { getLedgerDueMap } = require('./core/ledger/balances');
const waSources = require('./core/messaging/sources');
const conversations = require('./core/messaging/conversations');
const { classifyJid, groupJidFromKey, looksLikeGroupKey } = require('./core/messaging/source-policy');
const orderService = require('./core/orders/order-service');
const { OrderInputError } = require('./core/orders/order-items');
const { buildOrderMemo } = require('./core/orders/memo');
const { createAiDraft, confirmDraft, draftReplyText } = require('./core/orders/ai-draft');
const { getCustomerTimeline, getLedgerDue } = require('./core/ledger/timeline');
// B-2: financial timeline / due from the ledger once it is live; legacy order-based figures before
const getFinancialTimeline = async (number) => (await getCustomerTimeline(phoneFormatter.formatNumber(number))) ?? db.getCustomerFinancialLedger(number);
const getFinancialDNA = async (number) => {
    const dna = await db.getCustomerFinancialDNA(number);
    const due = await getLedgerDue(phoneFormatter.formatNumber(number));
    return due === null ? dna : { ...dna, totalDue: due };
};
const { assertSafeUrl, assertSafeUrlShape, SsrfError } = require('./core/net/ssrf-guard');

const isAllowedSocketOrigin = (origin, host) => {
    if (!origin) return true; // non-browser client (the WhatsApp worker); must still authenticate
    let url;
    try { url = new URL(origin); } catch (e) { return false; }
    if (host && url.host === host) return true; // same origin (nginx keeps Host)
    const extra = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (extra.includes(origin)) return true;
    // Dev: the Vite proxy rewrites Host (changeOrigin) but keeps the browser's localhost Origin
    return process.env.NODE_ENV !== 'production' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
};

const io = new Server(server, {
    // F9 (2026-12-09): the worker sends media as base64 (up to 25 MB files); the 1 MB default closed its
    // connection on any bigger photo / video (message lost, full inbox resync). core/messaging/media-limits.js
    maxHttpBufferSize: SOCKET_MAX_BUFFER_BYTES,
    allowRequest: (req, callback) => {
        const ok = isAllowedSocketOrigin(req.headers.origin, req.headers.host);
        if (!ok) console.warn(`[SOCKET] Rejected handshake from origin ${req.headers.origin}`);
        callback(null, ok);
    },
});

// Every connection is either the WhatsApp worker (service token) or a signed-in user.
io.use((socket, next) => {
    const serviceToken = socket.handshake.auth && socket.handshake.auth.serviceToken;
    if (serviceToken !== undefined) {
        if (!isValidServiceToken(serviceToken)) return next(new Error('Authentication error: invalid service token'));
        socket.isService = true;
        socket.join(SERVICE_ROOM);
        return next();
    }
    return socketAuthMiddleware(socket, next);
});
global.io = io; // Make io accessible globally for db.js and other modules

// Hub state (WhatsApp status, inbox sync guards, pending worker requests): socket/hub-state.js
const { state: hub } = require('./socket/hub-state');
// Campaign loops check this before every send (C-12): no sending while WhatsApp is not ready
require('./core/messaging/send-guard').setWhatsAppStateProvider(() => hub.waStatus.state);

const debugLog = (msg) => {
    try { fs.appendFileSync(path.join(__dirname, 'debug.log'), `[${new Date().toISOString()}] ${msg}\n`); } catch (e) { }
};

const isCurrentlyTransferred = (notes) => {
    if (!notes) return false;
    const lastTransfer = notes.lastIndexOf('[Transferred]');
    const lastRestore = notes.lastIndexOf('[Debt Restored]');
    return lastTransfer > -1 && lastTransfer > lastRestore;
};

// Behind nginx on the same host: trust X-Forwarded-* from loopback only (real client IP for the
// login rate limiter and session records).
app.set('trust proxy', 'loopback');

// The web app is same-origin (Vite proxy in dev, nginx in production), so CORS is OFF by default.
// Set CORS_ORIGINS="https://a.example,https://b.example" only if another origin must call the API.
const corsOrigins = (process.env.CORS_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean);
if (corsOrigins.length > 0) {
    app.use(cors({ origin: corsOrigins, credentials: true }));
}
// Phase A-9 (I-15): 500 responses carry a request id instead of internal error text (logged in full)
const { sanitizeServerErrors, errorHandler } = require('./core/http/error-responses');
app.use(sanitizeServerErrors);
app.use(express.json({ limit: '10mb' })); // bulk contact imports and 5,000-recipient campaigns

// Phase A-5: media (chat attachments, payment screenshots, catalog images) is no longer public.
// Browsers send the HttpOnly session cookie automatically with <img>/<audio>/<video> requests.
// Every file gets nosniff + a sandboxing CSP; only images/audio/video may render inline,
// everything else is forced to download (an uploaded .html/.pdf can never run in our origin).
app.use('/uploads',
    (req, res, next) => (req.method === 'GET' || req.method === 'HEAD'
        ? next()
        : res.status(405).json({ error: 'Method not allowed' })),
    require('./core/auth/auth-middleware').authenticateToken,
    express.static(ensureUploadsDir(), {
        index: false,
        dotfiles: 'deny',
        redirect: false,
        setHeaders: (res, filePath) => {
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.setHeader('Content-Security-Policy', "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'; sandbox");
            res.setHeader('Cache-Control', 'private, max-age=86400');
            if (!isInlineSafe(filePath)) {
                res.setHeader('Content-Disposition', `attachment; filename="${path.basename(filePath).replace(/"/g, '')}"`);
            }
        },
    }),
    (req, res) => res.status(404).json({ error: 'File not found' })
);

// Phase A-3: every /api route (and legacy alias) is authenticated and permission-checked here.
// See core/auth/route-permissions.js — unmatched routes are denied.
const { accessGate } = require('./core/auth/access-gate');
const { checkDiscountAllowed } = require('./core/auth/permissions');
app.use(accessGate);

// --- Enterprise Modular Routes (EAIOS Production Standard) ---
try {
    const authRoutes = require('./core/auth/auth-routes');
    const adminRoutes = require('./core/admin/admin-routes');
    const pluginRoutes = require('./core/plugins/plugin-routes');
    const { requirePlugin } = require('./core/plugins/plugin-middleware');
    const fishRoutes = require('./modules/fish-business/fish-routes');

    app.use('/api/v1/auth', authRoutes);
    app.use('/api/v1/admin', adminRoutes);
    app.use('/api/v1/plugins', pluginRoutes);
    app.use('/api/v1/fish', requirePlugin('fish-business'), fishRoutes);
    console.log('[EAIOS-BOOT] Core Auth, SuperAdmin, Plugin Engine & Fish Business modules registered.');
} catch (err) {
    console.warn('[EAIOS-BOOT] Warning loading modular routes:', err.message);
}

const uploadsDir = path.join(__dirname, 'uploads');
if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

const { cancelledProcesses, pausedProcesses } = require('./processManager');
const campaignService = new CampaignService(io, db, cancelledProcesses, pausedProcesses);

// Glue: Pipe events from schedulerBus to Socket.io for services that can't access 'io' directly
schedulerBus.on('service_event', (data) => {
    io.emit(data.event, data.payload);
});

// Process control, instant campaign run, system status, campaign tracker. -> routes/campaign-runs.js (B-5.4)
require('./routes/campaign-runs')(app, { campaignService, cancelledProcesses, db, io, parseJson,
    pausedProcesses, setCampaignCancelled, setCampaignPaused });

// Uploads (Single Instance Storage) and the IP geolocation proxy. -> routes/uploads.js (B-5.4)
const { getFileHash, assetFileExists } = require('./routes/uploads')(app, { db, ensureUploadsDir, fs,
    isAllowedUploadMime, multer, resolveUploadPath, storedFilename });

// Hub helpers (worker request / answer bookkeeping, inbox sync, source messages): socket/hub-helpers.js
const { sourceRefreshWaiters, INBOX_COOLDOWN_MS, HISTORY_RETENTION_DAYS, OLDER_HISTORY_PER_CHAT_MS,
    OLDER_HISTORY_PER_HOUR, isTooOld, MEDIA_REQUEST_TIMEOUT_MS, requestWhatsAppDelete,
    DASHBOARD_SEND_TIMEOUT_MS, DASHBOARD_MEDIA_SEND_TIMEOUT_MS, settleDashboardSend, INBOX_FULL_LIMIT,
    requestInboxSync, handleSourceMessage }
    = require('./socket/hub-helpers')({ UPLOADS_DIR, emitToChat, emitToService, fs, io, path, phoneFormatter,
        storedFilename, waSources });

// Socket.io hub: event policy, permission rooms and the handlers in socket/handlers/ (B-5.4)
require('./socket/hub')(io, { io, CHAT_ROOM, DASHBOARD_MEDIA_SEND_TIMEOUT_MS, DASHBOARD_SEND_TIMEOUT_MS,
    INBOX_COOLDOWN_MS, OLDER_HISTORY_PER_CHAT_MS, OLDER_HISTORY_PER_HOUR, SERVICE_ROOM, UPLOADS_DIR,
    aiService, assetFileExists, campaignService, cancelledProcesses, chatActions, chatAi, chatWorkspace,
    conversations, createAiDraft, db, debugLog, draftReplyText, emitToChat, emitToService,
    enforceEventPolicy, fs, getFileHash, handleSourceMessage, isTooOld, joinPermissionRooms,
    looksLikeGroupKey, messageStore, path, phoneFormatter, requestInboxSync, schedulerBus,
    settleDashboardSend, sourceRefreshWaiters, storedFilename, updateCampaignDelay, vectorService, waSources,
    webPush });

// Chat inbox API: media re-download, conversations, team inbox, saved filters, SLA report, push, chat AI. -> routes/chat-inbox.js (B-5)
require('./routes/chat-inbox')(app, { MEDIA_REQUEST_TIMEOUT_MS, UPLOADS_DIR, chatAi, chatSla, chatViews, chatWorkspace, conversations, createAiDraft, db, emitToChat, emitToService, fs, io, path, server, storedFilename, uploadsDir, vectorService, webPush });

// WhatsApp sources settings (groups / status / channels / broadcast). -> routes/wa-sources.js (B-5)
require('./routes/wa-sources')(app, { emitToService, io, sourceRefreshWaiters, waSources });

// --- REST Endpoint for WhatsApp Inbox Sync ---
app.get('/api/whatsapp/chats', async (req, res) => {
    try {
        if (hub.waStatus.state !== 'ready') {
            return res.status(503).json({ success: false, error: 'WhatsApp service not ready', chats: [] });
        }
        requestInboxSync(false);
        res.json({ success: true, message: 'Inbox chat sync requested' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// AI Brain: knowledge, catalog, categories, crawler, finance, procurement. -> routes/ai-brain.js (B-5)
require('./routes/ai-brain')(app, { SsrfError, assertSafeUrlShape, db, http, io, vectorService });

// OMS (order management) APIs. -> routes/oms.js (B-5)
const { handleOrderPayment, sendOrderError } = require('./routes/oms')(app, { OrderInputError, Server, SsrfError, aiService, assertSafeUrl, buildOrderMemo, cancelledProcesses, confirmDraft, db, http, io, orderService, paymentService, phoneFormatter, server });

// Intelligence evolution APIs (simulator, intents). -> routes/intelligence.js (B-5)
require('./routes/intelligence')(app, { aiService, db, vectorService });

// Customers, messages, settings and de-duplication APIs. -> routes/data.js (B-5)
require('./routes/data')(app, { chatActions, db, emitToChat, getLedgerDueMap, io });

// Analytics APIs. -> routes/analytics.js (B-5)
require('./routes/analytics')(app, { db });

// AI Brain order APIs. -> routes/ai-orders.js (B-5)
require('./routes/ai-orders')(app, { db, handleOrderPayment, io, orderService, sendOrderError });

// Template management and the legacy send API. -> routes/templates.js (B-5)
require('./routes/templates')(app, { db, emitToService, io, phoneFormatter });

// Campaign rules: policy, pre-launch estimate, report → group, follow-up sequences, rule-based groups. -> routes/campaign-rules.js
require('./routes/campaign-rules')(app, { db, io, phoneFormatter });

// Group and contact management. -> routes/contacts.js (B-5)
require('./routes/contacts')(app, { db, getFinancialDNA, getFinancialTimeline, getLedgerDueMap });

// AI template and content refinement. -> routes/ai-content.js (B-5)
require('./routes/ai-content')(app, { aiService, cancelledProcesses, chatActions, db, emitToChat, io, requestWhatsAppDelete });

// Smart bulk delete of campaign messages. -> routes/bulk-delete.js (B-5)
require('./routes/bulk-delete')(app, { cancelledProcesses, chatActions, db, emitToChat, io, requestWhatsAppDelete });

// Scheduled campaigns. -> routes/campaigns.js (B-5)
require('./routes/campaigns')(app, { CampaignService, db, getActiveExecutionState, io, pausedProcesses, setCampaignPaused });

// Campaign planning: sending queue, launch plan (start/finish/warnings), best hours, calendar, repeats.
require('./routes/campaign-planning')(app, { db });
require('./core/messaging/send-lane').attachIo(io);

// Send blocklist (opted out / not on WhatsApp / manual). -> routes/send-blocklist.js
require('./routes/send-blocklist')(app, { phoneFormatter });

// AI auto-reply and hand-over control. -> routes/ai-control.js (B-5)
require('./routes/ai-control')(app, { aiService, db });

// AI provider keys and failover configuration. -> routes/ai-config.js (B-5)
const { PORT, ensurePortAvailable } = require('./routes/ai-config')(app, { Server, aiService, db, execSync, vectorService });

// AI semantic cache control (human in the loop). -> routes/ai-cache.js (B-5)
require('./routes/ai-cache')(app, { aiService, crypto, db, vectorService });

// Background workers (outbox, AI retry/recovery, inbox delta, reminders, memory pulse): workers/
require('./workers').startAll({ aiService, chatWorkspace, conversations, db, emitToChat, emitToService, io, parseJson, phoneFormatter, requestInboxSync, webPush });

// Final error middleware (after all routes): thrown/next(err) errors -> generic 500 + request id
app.use(errorHandler);

if (process.env.NODE_ENV !== 'test') {
    require('./core/process/start-server')({ PORT, campaignService, db, ensurePortAvailable, initScheduler, io,
        server });
}

module.exports = app;
// For integration tests (test mode never calls listen()): the HTTP server and Socket.io instance.
module.exports.httpServer = server;
module.exports.io = io;
