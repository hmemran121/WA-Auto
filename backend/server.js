const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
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
const UPLOAD_MAX_BYTES = Math.max(1, parseInt(process.env.UPLOAD_MAX_MB || '25', 10)) * 1024 * 1024;
const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, ensureUploadsDir()),
    filename: (req, file, cb) => cb(null, storedFilename(file.mimetype))
});
const upload = multer({
    storage,
    limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 20 },
    fileFilter: (req, file, cb) => {
        if (isAllowedUploadMime(file.mimetype)) return cb(null, true);
        const err = new Error(`File type "${file.mimetype}" is not allowed.`);
        err.code = 'UNSUPPORTED_TYPE';
        return cb(err);
    },
});

/** True when a media_assets row points at a file that still exists inside uploads/. */
const assetFileExists = (asset) => {
    if (!asset || !asset.url) return false;
    const p = resolveUploadPath(asset.url);
    return !!p && fs.existsSync(p);
};

/** upload.single() with JSON errors instead of Express's HTML error page. */
const singleUpload = (field) => (req, res, next) => upload.single(field)(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
        return res.status(413).json({ error: `File is too large (max ${Math.round(UPLOAD_MAX_BYTES / 1024 / 1024)} MB).`, code: 'FILE_TOO_LARGE' });
    }
    if (err.code === 'UNSUPPORTED_TYPE') return res.status(415).json({ error: err.message, code: 'UNSUPPORTED_TYPE' });
    return res.status(400).json({ error: 'Upload rejected.', code: err.code || 'UPLOAD_ERROR' });
});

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

let waStatus = { state: 'disconnected', data: null, error: null };
// Campaign loops check this before every send (C-12): no sending while WhatsApp is not ready
require('./core/messaging/send-guard').setWhatsAppStateProvider(() => waStatus.state);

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
app.use(express.json());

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

// PRODUCTION-GRADE: Proactive Memory Management Pulse
setInterval(() => {
    if (global.gc) {
        const startMem = Math.round(process.memoryUsage().rss / 1024 / 1024);
        global.gc();
        const endMem = Math.round(process.memoryUsage().rss / 1024 / 1024);
        console.log(`[Pulse] 🧠 RAM Cleared: ${startMem}MB -> ${endMem}MB`);
    }
}, 1000 * 60 * 30); // Every 30 minutes

const { cancelledProcesses, pausedProcesses } = require('./processManager');
const campaignService = new CampaignService(io, db, cancelledProcesses, pausedProcesses);

// Glue: Pipe events from schedulerBus to Socket.io for services that can't access 'io' directly
schedulerBus.on('service_event', (data) => {
    io.emit(data.event, data.payload);
});

// Process Control Endpoints
app.patch('/api/processes/:id/cancel', async (req, res) => {
    const id = String(req.params.id);
    cancelledProcesses.set(id, true);
    campaignService.cancelProcess(id); // Notify campaign service
    setCampaignCancelled(id, db).catch(() => { }); // Also notify scheduler if it's a scheduled execution

    // Sync DB status for scheduled campaigns
    await db.cancelScheduledCampaign(id).catch(() => { });

    try {
        await db.removeActiveExecution(id);
    } catch (err) { }

    io.emit('scheduled_campaigns_changed');
    res.json({ success: true, message: `Process ${id} marked for cancellation` });
});

app.patch('/api/processes/:id/pause', async (req, res) => {
    try {
        const id = String(req.params.id);
        if (pausedProcesses.has(id)) {
            return res.json({ success: true, message: 'Already paused' });
        }
        pausedProcesses.set(id, true);
        setCampaignPaused(id, true); // Notify scheduler engine
        await db.updateActiveExecutionProgress(id, null, 'paused').catch(() => { });
        await db.toggleScheduledCampaignPause(id, true).catch(() => { }); // Persist to DB if scheduled

        io.emit('scheduled_campaigns_changed');
        io.emit('execution_state_changed', { campaignId: id, state: 'paused' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/processes/:id/resume', async (req, res) => {
    try {
        const id = String(req.params.id);

        // 1. In-memory update
        pausedProcesses.delete(id);
        setCampaignPaused(id, false); // Notify scheduler engine

        // 2. DB Update for Active Executions (Instant/Running)
        const allExecutions = await db.getActiveExecutions().catch(() => []);
        const exe = allExecutions.find(e => e.id === id);
        if (exe) {
            await db.updateActiveExecutionProgress(id, exe.current_index, 'running').catch(() => null);
        }

        // 3. DB Update for Scheduled Campaigns (Pending/Countdown)
        await db.toggleScheduledCampaignPause(id, false).catch(() => { });

        io.emit('scheduled_campaigns_changed');
        io.emit('execution_state_changed', { campaignId: id, state: 'running' });
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// ── Enterprise Outbox Dispatcher (Background Worker) ────────────────
const startOutboxWorker = () => {
    console.log('[Outbox] Starting Background Dispatcher...');
    
    // Recovery: On startup, reset any 'sending' status messages to 'pending'
    db.resetStaleOutbox().then(res => {
        if (res && res.changes > 0) console.log(`[Outbox] 🩹 Recovered ${res.changes} stalled messages.`);
    }).catch(e => console.error('[Outbox] Recovery failed:', e));

    let isDispatching = false; // Mutex to strictly prevent overlapping ticks and duplicate sends

    setInterval(async () => {
        // Concurrency Guard: Only dispatch if service is READY and worker is not already running
        if (isDispatching) return;
        if (waStatus.state !== 'ready') return;

        isDispatching = true;
        try {
            // Periodic Recovery: Reset any messages stuck in 'sending' for > 3 minutes (e.g. if connection dropped)
            try { await db.resetStaleOutbox(3); } catch (recErr) {}

            const pending = await db.getPendingFromOutbox(5); // Process in small batches
            if (!pending || pending.length === 0) return;

            console.log(`[Outbox] 📦 Dispatching batch of ${pending.length} pending messages...`);

            for (const item of pending) {
                // --- SANITY CHECK: MALFORMED JID GUARD ---
                if (!item.chat_id || item.chat_id === '@c.us' || item.chat_id === '@g.us') {
                    console.warn(`[Outbox] ⚠️ Skipping malformed entry ${item.id}: Invalid chat_id='${item.chat_id}'`);
                    await db.updateOutboxStatus(item.id, 'failed', 'Malformed Chat ID (Empty Number)', true);
                    continue;
                }

                // Atomic CAS: Mark as sending to prevent duplicate dispatch in next interval
                await db.updateOutboxStatus(item.id, 'sending');

                const mediaPayload = item.media_payload ? parseJson(item.media_payload) : null;
                const options = item.options ? JSON.parse(item.options) : {};
                const metadata = item.metadata ? parseJson(item.metadata) : {};

                let targetChatId = item.chat_id;
                if (phoneFormatter.isLid(targetChatId)) {
                    const pureDigits = targetChatId.split('@')[0].replace(/[^\d]/g, '');
                    targetChatId = `${pureDigits}@lid`;
                }

                emitToService(io, 'service_send_message', {
                    chatId: targetChatId,
                    text: item.text,
                    mediaPath: mediaPayload?.url || null,
                    mediaType: mediaPayload?.type || null,
                    options: options,
                    queueId: item.id, // THE ANCHOR: Service MUST return this
                    sentVia: metadata.isSystemMemo ? 'system' : (metadata.sent_via || 'ai'),
                    to: metadata.customer_number || item.chat_id.split('@')[0],
                    contactName: metadata.contactName || 'Customer'
                });

                // Anti-Ban & Puppeteer stability gap (1.2s delay between outbox items to prevent DOM clashes)
                await new Promise(r => setTimeout(r, 1200));
            }
        } catch (err) {
            console.error('[Outbox Worker Error]', err);
        } finally {
            isDispatching = false;
        }
    }, 4000); // Check every 4 seconds
};

if (process.env.NODE_ENV !== 'test') {
    startOutboxWorker();
}

/**
 * AI Configuration Recovery Worker (Persistence Guard)
 * Automatically resets 'limit_exceeded' and 'error' flags to 'active' 
 * periodically to allow the system to recover from transient outages.
 */
const startAIConfigRecoveryWorker = () => {
    // Initial reset on startup
    db.resetStaleAIConfigs().catch(e => console.error('[AI Recovery] Startup reset error:', e));

    setInterval(async () => {
        try {
            const result = await db.resetStaleAIConfigs();
            if (result.changes > 0) {
                console.log(`[AI Recovery] 🔄 Automatically re-enabled ${result.changes} AI configurations.`);
            }
        } catch (err) {
            console.error('[AI Recovery Worker Error]', err);
        }
    }, 30 * 60000); // Check every 30 minutes
};

if (process.env.NODE_ENV !== 'test') {
    startAIConfigRecoveryWorker();
}

/**
 * AI Generation Retry Worker (Business Continuity)
 * Picks up failed AI generation tasks from the queue and retries them.
 * This ensures no customer message goes unanswered due to temporary AI outages.
 */
const recoverUnrepliedMessages = async () => {
    try {
        const profile = await db.getBusinessProfile();
        if (!profile || profile.ai_auto_reply_enabled !== 'true') return;

        const unreplied = await db.getUnrepliedIncomingMessages(24);
        if (!unreplied || unreplied.length === 0) return;

        console.log(`[Offline-Recovery] 🔄 Found ${unreplied.length} un-replied customer messages. Processing recovery...`);

        for (const msg of unreplied) {
            const customerNumber = msg.number;
            const text = msg.text;

            // 🛡️ Guard 1: Skip if human agent manually replied since customer message
            const hasReplied = await db.hasRepliedSince(customerNumber, msg.timestamp);
            if (hasReplied) {
                console.log(`[Offline-Recovery] 🛑 Skipping ${customerNumber}. Manual reply detected.`);
                continue;
            }

            // 🛡️ Guard 2: Skip if task is already in queue
            const isQueued = await db.isAIRetryQueuedForNumber(customerNumber);
            if (isQueued) continue;

            console.log(`[Offline-Recovery] ⚡ Auto-queuing recovery task for ${customerNumber}: "${text.substring(0, 30)}..."`);
            
            const enhancedContext = await db.getEnhancedConversationContext(customerNumber, 10);
            
            await db.addAIRetryTask(
                customerNumber,
                text,
                {
                    context: enhancedContext.fullContext,
                    history: enhancedContext.fullContext,
                    userMessage: text,
                    businessName: profile.company_name,
                    customerNumber: customerNumber,
                    receivedAt: msg.timestamp,
                    notifyName: msg.contact_name || 'Customer'
                }
            );
        }
    } catch (e) {
        console.error('[Offline-Recovery Error]', e.message);
    }
};

const startAIRetryWorker = () => {
    // Initial startup reset and unreplied recovery scan
    db.resetStaleAIRetryTasks()
        .then(() => recoverUnrepliedMessages())
        .catch(e => console.error('[AI-Retry] Startup reset error:', e));

    setInterval(async () => {
        // Periodically check for unreplied offline messages
        await recoverUnrepliedMessages();

        try {
            const pendingTasks = await db.getPendingAIRetryTasks(5);
            if (!pendingTasks || pendingTasks.length === 0) return;

            console.log(`[AI-Retry-Worker] 🔄 Attempting recovery for ${pendingTasks.length} pending AI tasks...`);

            for (const task of pendingTasks) {
                try {
                    // Mark as processing to handle concurrent workers/restarts
                    await db.updateAIRetryStatus(task.id, 'processing');

                    const payload = parseJson(task.payload);
                    const { context, history, userMessage, businessName, customerNumber, receivedAt } = payload;

                    // 🛡️ SUPER HYBRID GUARD: Check if human already replied manually
                    if (receivedAt) {
                        const hasReplied = await db.hasRepliedSince(customerNumber, receivedAt);
                        if (hasReplied) {
                            console.log(`[AI-Hybrid] 🛑 Skipping retry for ${customerNumber}. Manual reply detected.`);
                            await db.deleteAIRetryTask(task.id);
                            continue;
                        }
                    }

                    // Execute AI generation
                    const aiResult = await aiService.generateAutoReply({
                        context,
                        history,
                        userMessage,
                        businessName,
                        customerNumber
                    });

                    if (aiResult && aiResult.reply) {
                        const cleanNumber = phoneFormatter.formatNumber(customerNumber);
                        const chatId = `${cleanNumber}@c.us`;

                        // Queue to Outbox (Standard Delivery)
                        await db.addOutgoingQueue(chatId, aiResult.reply, null, {}, {
                            customer_number: cleanNumber,
                            contactName: payload.notifyName || 'Customer',
                            isRecovered: true
                        });

                        // Mark as completed (Delete from queue)
                        await db.deleteAIRetryTask(task.id);
                        console.log(`[AI-Retry-Worker] ✅ Successfully recovered reply for ${customerNumber}`);
                    }
                } catch (taskErr) {
                    console.error(`[AI-Retry-Worker] ❌ Retry failed for task ${task.id}:`, taskErr.message);
                    await db.updateAIRetryStatus(task.id, 'failed', taskErr.message);
                }
            }
        } catch (err) {
            console.error('[AI-Retry-Worker Internal Error]', err);
        }
    }, 2 * 60000); // Check every 2 minutes
};

if (process.env.NODE_ENV !== 'test') {
    startAIRetryWorker();
}

/**
 * POST /api/campaigns/run-instant
 * Starts a server-side mass campaign.
 * Body: { targets: Contact[], text: string, attachments: [], templateId: number }
 */
const idempotencyCache = new Map();

app.post('/api/campaigns/run-instant', (req, res) => {
    const { targets, text, attachments, templateId, delayMin, delayMax, executionWindows, respectExecutionWindows } = req.body;

    // Quick Hash for Request Lock (Prevents double-clicks)
    const reqHash = `launch_${req.ip}_${targets?.length}_${text?.substring(0, 20)}`;
    if (idempotencyCache.has(reqHash)) {
        return res.status(429).json({ error: 'Duplicate request detected. Please wait.', success: false });
    }
    idempotencyCache.set(reqHash, true);
    setTimeout(() => idempotencyCache.delete(reqHash), 3000);

    if (!targets || !Array.isArray(targets) || targets.length === 0) {
        return res.status(400).json({ error: 'targets array is required' });
    }
    const processId = `instant_campaign_${Date.now()}`;

    // Start background process
    campaignService.runInstantCampaign(processId, {
        targets,
        text,
        attachments,
        templateId,
        delayMin,
        delayMax,
        executionWindows,
        respectExecutionWindows
    });

    res.json({ success: true, processId });
});

app.get('/api/system/status', (req, res) => {
    res.json({
        success: true,
        whatsapp: waStatus.state, // 'initial', 'ready', 'qr', etc.
        timestamp: new Date().toISOString()
    });
});

// ── Unified Campaign Tracker APIs ──────────────────────────────────────────

app.get('/api/campaigns', async (req, res) => {
    try {
        const campaigns = await db.getAllCampaigns();
        res.json({ success: true, campaigns });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/campaigns/:id/details', async (req, res) => {
    try {
        const campaignId = req.params.id;
        const messages = await db.getCampaignMessages(campaignId);

        // Ensure accurate breakdown
        const sent = messages.filter(m => ['sent', 'delivered', 'read'].includes(m.status));
        const failed = messages.filter(m => m.status.startsWith('error'));
        // Include pending or unknown as well if necessary

        res.json({ success: true, messages, summary: { total: messages.length, sent: sent.length, failed: failed.length } });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/campaigns/:id/resend', async (req, res) => {
    try {
        const campaignId = req.params.id;

        // Quick Hash for Request Lock (Prevents double-clicks triggering dual db wipe)
        const reqHash = `resend_${req.ip}_${campaignId}`;
        if (idempotencyCache.has(reqHash)) {
            return res.status(429).json({ error: 'Duplicate resend request detected. Please wait.', success: false });
        }
        idempotencyCache.set(reqHash, true);
        setTimeout(() => idempotencyCache.delete(reqHash), 5000); // 5s lock for DB heavy lifting

        // Fetch the campaign to get template, message, delays etc
        const campaigns = await db.getAllCampaigns();
        const campaign = campaigns.find(c => String(c.id) === String(campaignId));

        if (!campaign) {
            return res.status(404).json({ success: false, error: 'Campaign not found' });
        }

        // Fetch failed messages
        const messages = await db.getCampaignMessages(campaignId);
        const failedNumbers = messages.filter(m => m.status.startsWith('error')).map(m => m.number);

        if (failedNumbers.length === 0) {
            return res.json({ success: false, message: 'No failed messages found to resend.' });
        }

        // Clean up historic failures to prevent duplicate entries before processing
        await db.clearFailedMessagesAndDecrementCount(campaignId, failedNumbers.length);

        // Reconstruct targets for the engine
        const targets = failedNumbers.map(num => ({ name: 'Unknown', number: num, phone: num }));

        // Re-use logic from run-instant-campaign
        const processId = `resend_campaign_${Date.now()}`;

        // Determine attachments based on template usage
        let attachments = [];
        let text = campaign.message;

        // Call the service to run only for failed numbers
        campaignService.runInstantCampaign(processId, {
            targets,
            text,
            attachments,
            templateId: campaign.template_id,
            delayMin: campaign.delayMin,
            delayMax: campaign.delayMax,
            executionWindows: campaign.execution_windows ? parseJson(campaign.execution_windows) : [],
            respectExecutionWindows: Boolean(campaign.respect_execution_windows),
            resyncCampaignId: campaign.id // Pass back the original campaign ID to append updates to the same campaign
        });

        res.json({ success: true, processId, resentCount: targets.length });
    } catch (err) {
        console.error('Smart Resend Error:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

/**
 * Calculate SHA-256 hash of a file
 */
const getFileHash = (filePath) => {
    return new Promise((resolve, reject) => {
        const hash = crypto.createHash('sha256');
        const stream = fs.createReadStream(filePath);
        stream.on('data', (data) => hash.update(data));
        stream.on('end', () => resolve(hash.digest('hex')));
        stream.on('error', (err) => reject(err));
    });
};

// Upload Endpoint with Single Instance Storage (SIS)
// Legacy non-/api paths ('/upload', '/customers', '/messages', '/send-message') are kept as temporary
// aliases; the frontend now uses the /api/* forms so they work behind the nginx /api proxy.
app.post(['/api/upload', '/upload'], singleUpload('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });

    try {
        const filePath = req.file.path;
        const fileHash = await getFileHash(filePath);

        // Check if file already exists in SIS
        // Reuse only if the stored file still exists (a stale row used to return a broken URL)
        const existingAsset = await db.getAssetByHash(fileHash);
        if (assetFileExists(existingAsset)) {
            console.log(`[SIS] Duplicate file detected (${fileHash}). Reusing existing asset: ${existingAsset.url}`);
            // Delete the duplicate file just uploaded
            fs.unlinkSync(filePath);
            return res.json({
                url: existingAsset.url,
                filename: existingAsset.filename,
                originalName: req.file.originalname,
                mimetype: existingAsset.type,
                isDuplicate: true
            });
        }

        // Save new asset to DB
        const fileUrl = `/uploads/${req.file.filename}`;
        await db.saveAsset({
            hash: fileHash,
            url: fileUrl,
            type: req.file.mimetype,
            filename: req.file.filename,
            is_protected: 0
        });

        res.json({
            url: fileUrl,
            filename: req.file.filename,
            originalName: req.file.originalname,
            mimetype: req.file.mimetype,
            isDuplicate: false
        });
    } catch (err) {
        console.error('[Upload] SIS Error:', err);
        // Fallback to normal upload response if SIS fails
        res.json({
            url: `/uploads/${req.file.filename}`,
            filename: req.file.filename,
            originalName: req.file.originalname,
            mimetype: req.file.mimetype
        });
    }
});

// Backend Proxy for IP Geolocation to bypass Browser cors/adblock
app.get('/api/location', async (req, res) => {
    try {
        let lat, lng;
        // Try Primary
        try {
            const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
            const r1 = await fetch('https://ipwho.is/');
            const d1 = await r1.json();
            if (d1.success && d1.latitude && d1.longitude) {
                lat = d1.latitude;
                lng = d1.longitude;
            }
        } catch (e) { }

        // Try Secondary
        if (!lat || !lng) {
            try {
                const fetch = (...args) => import('node-fetch').then(({ default: fetch }) => fetch(...args));
                const r2 = await fetch('https://get.geojs.io/v1/ip/geo.json');
                const d2 = await r2.json();
                if (d2.latitude && d2.longitude) {
                    lat = d2.latitude;
                    lng = d2.longitude;
                }
            } catch (e) { }
        }

        if (lat && lng) {
            return res.json({ success: true, latitude: lat, longitude: lng });
        } else {
            return res.status(500).json({ success: false, error: 'All location providers failed' });
        }
    } catch (err) {
        return res.status(500).json({ success: false, error: err.message });
    }
});

// Internal communication with WA-Service
// ── WhatsApp sources (groups / status / channels / broadcast) ─────────────────────────────
// Non-direct chats are kept only when switched on in Settings > WhatsApp sources. They are stored as
// their own chats (messages.chat_kind), never as customers, and the AI never answers them.
const sourceRefreshWaiters = new Set();
let inboxRequestAt = 0;       // in-flight guard: one inbox sync at a time
let inboxCompletedAt = 0;     // cooldown: a finished sync is reused for 60 s
let lastInboxChats = [];
const INBOX_COOLDOWN_MS = 60 * 1000;
const HISTORY_RETENTION_DAYS = 730; // Q6: message text is kept >= 2 years; older WhatsApp history is not imported

// "Load older messages from the phone": manual and rate-limited (WhatsApp may flag aggressive syncing)
const OLDER_HISTORY_PER_CHAT_MS = 60 * 1000;
const OLDER_HISTORY_PER_HOUR = 10;
const olderHistoryLastByChat = new Map();
let olderHistoryWindow = [];
const isTooOld = (ts) => {
    const t = typeof ts === 'number' ? ts * 1000 : new Date(ts).getTime();
    return Number.isFinite(t) && Date.now() - t > HISTORY_RETENTION_DAYS * 24 * 60 * 60 * 1000;
};
let lastLoggedServiceState = null;

// Media re-download requests (staff press "download" on a message without its file)
const mediaRequests = new Map(); // requestId -> resolve
const MEDIA_REQUEST_TIMEOUT_MS = 45000;

// "Delete for everyone" requests waiting for the worker's answer. The answer arrives on the worker's
// socket; it used to be awaited with io.on(), which never fires for socket events, so every delete
// timed out and reported failure although WhatsApp had deleted the message.
const deleteRequests = new Map(); // whatsappId -> [resolve]
const requestWhatsAppDelete = (whatsappId, timeoutMs = 15000) => new Promise((resolve) => {
    const done = (r) => { clearTimeout(timer); resolve(r); };
    const timer = setTimeout(() => {
        const list = (deleteRequests.get(whatsappId) || []).filter((f) => f !== done);
        if (list.length) deleteRequests.set(whatsappId, list); else deleteRequests.delete(whatsappId);
        resolve({ success: false, error: 'WhatsApp did not answer in time.' });
    }, timeoutMs);
    deleteRequests.set(whatsappId, [...(deleteRequests.get(whatsappId) || []), done]);
    emitToService(io, 'service_delete_message', { whatsappId });
});

// Dashboard sends waiting for the worker's result: no answer in time -> the chat shows "unconfirmed"
// (never "sent"), so staff check WhatsApp instead of trusting a single tick.
const dashboardSends = new Map(); // correlationId -> timer
const DASHBOARD_SEND_TIMEOUT_MS = 60 * 1000;
const DASHBOARD_MEDIA_SEND_TIMEOUT_MS = 150 * 1000;
const settleDashboardSend = (correlationId) => {
    const t = correlationId && dashboardSends.get(correlationId);
    if (t) { clearTimeout(t); dashboardSends.delete(correlationId); }
};

// Inbox thread index: full sync on 'ready' / manual Sync, delta (changed chats) every 10 minutes
const INBOX_FULL_LIMIT = 5000;
const INBOX_DELTA_MS = 10 * 60 * 1000;
let lastThreadSyncSec = 0;
const requestInboxSync = (delta = false) => {
    inboxRequestAt = Date.now();
    const since = delta && lastThreadSyncSec ? lastThreadSyncSec - 60 : 0; // 1 min overlap
    emitToService(io, 'service_get_inbox_chats', since ? { limit: INBOX_FULL_LIMIT, since } : { limit: INBOX_FULL_LIMIT });
};
setInterval(() => {
    if (waStatus.state !== 'ready' || Date.now() - inboxRequestAt < 15000) return;
    requestInboxSync(true);
}, INBOX_DELTA_MS).unref();

const handleSourceMessage = async (data) => {
    const { chatKind, chatKey, jid, text, whatsappId, media, senderNumber, senderName, chatName, quotedMsg, metadata } = data;
    if (!chatKey || !(await waSources.allowedNow(chatKind, jid))) return; // switched off: drop
    if (chatKind === 'group' && chatName) await waSources.upsertSeen([{ jid, chatKey, kind: 'group', name: chatName }]);

    let mediaPath = null;
    if (media && media.data) {
        const filename = storedFilename(media.mimetype); // server-generated name (A-5)
        await fs.promises.writeFile(path.join(UPLOADS_DIR, filename), media.data, 'base64');
        mediaPath = `/uploads/${filename}`;
    }
    const cleanSender = senderNumber ? (phoneFormatter.formatNumber(senderNumber) || senderNumber) : null;
    const row = await waSources.storeSourceMessage({
        chatKind, chatKey, text, whatsappId, mediaPath, mediaType: media ? media.mimetype : null,
        senderNumber: cleanSender, senderName, quotedMsg, metadata: metadata ? (typeof metadata === 'string' ? JSON.parse(metadata) : metadata) : null,
        timestamp: new Date().toISOString(),
    });
    if (!row) return; // already stored
    const source = await waSources.sourceByKey(chatKey);
    emitToChat(io, 'new_message', {
        id: row.id, number: chatKey, text, timestamp: row.timestamp, status: 'received', type: 'received',
        contactName: (source && source.name) || chatName || chatKey, whatsapp_id: whatsappId,
        media_path: mediaPath, media_type: row.media_type, quotedMsg,
        chat_kind: chatKind, sender_number: cleanSender, sender_name: senderName,
        sender_customer_name: await waSources.customerNameFor(cleanSender),
    });
};

io.on('connection', async (socket) => {
    // The WhatsApp worker filters groups/status/channels with the policy from Settings (pushed on connect)
    if (socket.isService) waSources.pushPolicy(socket);
    // Must run before any handler is registered: every event is checked against socket-policy.js
    enforceEventPolicy(socket);
    joinPermissionRooms(socket); // chat contents go only to users with chat.view
    console.log('Socket Client connected:', socket.id, socket.isService ? '(wa-service)' : `(${socket.user && socket.user.role})`);

    // Initial status for Dashboard and all new clients
    socket.emit('status_update', waStatus);
    if (waStatus.state === 'qr' && waStatus.data) socket.emit('qr', waStatus.data);

    // Initial DB-backed sync runs in the BACKGROUND. It used to be awaited before any socket.on()
    // below was registered, so events a client sent right after connecting (e.g. the worker's first
    // service_status_update after a reconnect) were silently dropped while these queries ran.
    (async () => {
        // Emit active persistent executions for Floating Controller
        try {
            const actives = await db.getActiveExecutions();
            if (actives.length > 0) {
                socket.emit('active_executions_sync', actives);
            }
        } catch (e) { }

        // Professional Auto-Connect Sync: Fetch last known account from DB
        try {
            const account = await db.getConnectedAccount();
            if (account) {
                // Merge account info into status if it's missing but we have it in DB
                if (!waStatus.accountInfo && (waStatus.state === 'ready' || waStatus.state === 'authenticated')) {
                    waStatus.accountInfo = account;
                    socket.emit('status_update', waStatus);
                }
            }
        } catch (e) { }
    })();

    // Manual status request
    socket.on('get_status', () => {
        socket.emit('status_update', waStatus);
        if (waStatus.state === 'qr' && waStatus.data) socket.emit('qr', waStatus.data);
    });

    // --- FROM WA-SERVICE ---
    socket.on('service_account_info', async (data) => {
        console.log(`[Hub] Received Account Info: ${data.name} (${data.number})`);
        waStatus.accountInfo = data;
        try {
            await db.updateConnectedAccount(data);
        } catch (err) {
            console.error('[Hub] DB Error saving account info:', err.message);
        }
        io.emit('status_update', waStatus);
    });

    socket.on('service_status_update', (data) => {
        socket.isWaService = true;
        if (data.state !== lastLoggedServiceState) {
            console.log(`[Hub] Service Status Update: ${data.state}`);
            lastLoggedServiceState = data.state;
        }
        
        // Preserve accountInfo if not provided in the update
        const currentAccount = waStatus.accountInfo;
        waStatus = { ...data };
        if (!waStatus.accountInfo) waStatus.accountInfo = currentAccount;

        if (data.state === 'error') {
            waStatus.error = data.data || 'Unknown Service Error';
        } else {
            waStatus.error = null;
        }

        io.emit('status_update', waStatus);
        if (data.state === 'qr') io.emit('qr', data.data);
        if (data.state === 'ready') {
            emitToService(io, 'service_list_sources', {});
            io.emit('ready');
            setTimeout(() => {
                if (Date.now() - inboxRequestAt < 15000 || Date.now() - inboxCompletedAt < INBOX_COOLDOWN_MS) return; // already asked / just synced
                console.log('[Hub] ⚡ WhatsApp ready: syncing the inbox thread index...');
                requestInboxSync(false);
            }, 2000);
        }
    });

    socket.on('update_campaign_content', async (data) => {
        const { id, campaignId, text } = data;
        console.log(`[Hub] Live Update Request: id=${id}, campaignId=${campaignId}, textLength=${text?.length}`);

        if (id) {
            // Instant Campaign
            campaignService.updateActiveContent(id, text);
        } else if (campaignId) {
            // Scheduled Campaign
            const { updateScheduledContent } = require('./scheduler');
            updateScheduledContent(campaignId, text);
        }

        io.emit('campaign_content_updated', { id, campaignId, text });
    });

    socket.on('disconnect', () => {
        console.log('Socket Client disconnected:', socket.id);
        if (socket.isWaService) {
            console.log('[Hub] WA-Service socket closed. Waiting for heartbeat/reconnect...');
            // Don't immediately reset to initial, wait a bit for potential reconnection
            setTimeout(() => {
                if (waStatus.state !== 'ready' && waStatus.state !== 'authenticated') {
                    // Check if it's still disconnected after 5s
                    // This prevents UI flicker during service restarts
                }
            }, 5000);
        }
    });



    socket.on('service_new_message', async (data) => {
        if (data && data.chatKind && data.chatKind !== 'direct') {
            try { await handleSourceMessage(data); } catch (e) { console.error('[Hub] Source message error:', e.message); }
            return;
        }
        const { from, text, whatsappId, media, notifyName, quotedMsg, metadata } = data;
        let mediaPath = null;
        let mediaType = null;

        if (media) {
            // Phase A-5 (C-4): the stored name is generated here; media.filename from the payload is
            // never used as a path (it used to be, which allowed writing "../server.js").
            const storedName = storedFilename(media.mimetype);
            const tempFileName = `temp_${storedName}`;
            const tempPath = path.join(UPLOADS_DIR, tempFileName);
            fs.writeFileSync(tempPath, media.data, 'base64');

            try {
                const fileHash = await getFileHash(tempPath);
                // Reuse only if the stored file still exists (a stale row used to return a broken URL)
                const existingAsset = await db.getAssetByHash(fileHash);

                if (assetFileExists(existingAsset)) {
                    console.log(`[SIS] Incoming duplicate detected. Reusing: ${existingAsset.url}`);
                    fs.unlinkSync(tempPath);
                    mediaPath = existingAsset.url;
                } else {
                    const finalPath = path.join(UPLOADS_DIR, storedName);
                    fs.renameSync(tempPath, finalPath);
                    mediaPath = `/uploads/${storedName}`;
                    await db.saveAsset({
                        hash: fileHash,
                        url: mediaPath,
                        type: media.mimetype,
                        filename: storedName
                    });
                }
            } catch (e) {
                console.error('[SIS] Incoming Hash Error:', e);
                mediaPath = `/uploads/${tempFileName}`; // Fallback to temp if hashing fails
            }
            mediaType = media.mimetype;
        } else if (data.mediaTypeHint) {
            mediaType = String(data.mediaTypeHint).slice(0, 50); // no file yet: "download" can retry it later
        }

        const timestamp = new Date().toISOString();

        // 🔒 GUARD 1.5: Reject Non-Numeric or Malformed Senders (Prevents @c.us loop)
        const cleanFrom = phoneFormatter.formatNumber(from);
        if (!cleanFrom || from === 'status@broadcast') {
            return; // Silently ignore non-customer senders
        }

        // Preserve existing contact name if current notifyName is generic or Guest
        let finalContactName = notifyName;
        try {
            const existingCustomer = await new Promise((resolve) => {
                db.getCustomerByPhone(cleanFrom, (err, row) => resolve(row));
            });
            if (existingCustomer?.name && existingCustomer.name !== 'Unknown' && existingCustomer.name !== 'Guest') {
                finalContactName = existingCustomer.name;
            }
        } catch (e) { }

        // Smart Sync: Automagically save/update customer
        try {
            await db.syncCustomer(finalContactName, cleanFrom);
        } catch (syncErr) {
            console.error('[Hub] Sync Error:', syncErr.message);
        }

        const savedMsg = await db.addMessage(cleanFrom, text, timestamp, 'received', 'received', whatsappId, mediaPath, mediaType, null, quotedMsg, metadata);
        if (savedMsg && savedMsg.id) {
            webPush.notifyIncoming({ chatKey: cleanFrom, name: finalContactName, text }).catch(() => {});
            chatWorkspace.wakeOnIncoming(cleanFrom)
                .then((woke) => { if (woke) emitToChat(io, 'conversation_updated', { chat_key: cleanFrom, snoozed_until: null, snooze_note: null }); })
                .catch(() => { /* before the chat-workspace migration */ });
        }

        // Track Response in Analytics
        try {
            await db.recordTemplateResponse(cleanFrom);
            io.emit('analytics_update', { type: 'response', number: cleanFrom });
        } catch (resErr) {
            console.error('[Hub] Analytics Response Error:', resErr);
        }

        emitToChat(io, 'new_message', {
            id: savedMsg.id,
            number: cleanFrom,
            text,
            timestamp,
            status: 'received',
            type: 'received',
            contactName: finalContactName || 'Unknown',
            whatsapp_id: whatsappId,
            media_path: mediaPath,
            media_type: mediaType,
            quotedMsg: quotedMsg,
            metadata: metadata
        });

        /* AI ULTRA-HYBRID RAG Auto Reply Hook */
        try {
            const profile = await db.getBusinessProfile();
            const aiStatus = await db.getCustomerAIStatus(cleanFrom);

            // 🔒 GUARD 1: Global and Customer-specific AI status checks
            const isAIEnabled = profile.ai_auto_reply_enabled === 'true';
            const isCustomerPaused = aiStatus.ai_paused === 1;

            if (isAIEnabled && !isCustomerPaused && text && !from.includes('@g.us')) {
                // 🔒 GUARD 2: Specific keyword check for MANUAL handover request
                const isHandoverRequested = /(talk to human|agent|মানুষ|অধিকার|মালিক|human|customer care)/i.test(text);
                
                if (isHandoverRequested) {
                    await db.updateCustomerAIStatusByNumber(from, { handover_requested: 1 });
                    emitToChat(io, 'handover_alert', { number: from, name: notifyName });
                    webPush.notify(null, { type: 'handover', chatKey: from, tag: `handover-${from}`, title: '🙋 কাস্টমার মানুষের সাথে কথা বলতে চান', body: notifyName || from }).catch(() => {});
                }

                if (!isHandoverRequested) {
                    const languageNeutralParser = require('./utils/languageNeutralParser');
                    const queryAnalysis = languageNeutralParser.analyzeQueryIntent(text);

                    // 🛡️ GUARD 2.5: Silently ignore internal system tasks (e.g. 'Task: auto_reply')
                    if (queryAnalysis.isSystemTask) {
                        console.log(`[Hub] 🛑 Internal system task string ignored: "${text.substring(0, 30)}"`);
                        return;
                    }

                    const queryLower = text.trim().toLowerCase();
                    const normalizedQuery = queryLower
                        .replace(/[?।!]/g, '')
                        .replace(/\s+/g, ' ');

                    const queryHash = crypto.createHash('sha256').update(normalizedQuery).digest('hex');
                    let cachedResponse = null;
                    let aiResult = null;
                    let queryEmbedding = null;

                    // Layer 1: Exact Cache Check
                    try {
                        cachedResponse = await db.getCachedAIResponse(queryHash);
                    } catch(e) {}

                    // Fetch Dynamic Cache Settings
                    let semanticThresholdVal = 0.95;
                    try {
                        const thresholdSetting = await db.getSetting('cache_similarity_threshold');
                        if (thresholdSetting) semanticThresholdVal = parseFloat(thresholdSetting);
                    } catch (e) {}

                    // Step 1: Fetch Enhanced Context (Summary + Last 10 Raw Messages)
                    const enhancedContext = await db.getEnhancedConversationContext(from, 10);

                    // Layer 2: Universal Vector Semantic Cache Check (Active for ALL messages, no rawCount limit!)
                    if (!cachedResponse && !queryAnalysis.isDynamicMath && !queryAnalysis.isContextDependent) {
                        try {
                            queryEmbedding = await vectorService.generateEmbedding(normalizedQuery);
                            const semanticHit = await vectorService.getSemanticCachedResponse(text, null, 'default', queryEmbedding);
                            if (semanticHit) {
                                cachedResponse = { response_text: typeof semanticHit === 'string' ? semanticHit : JSON.stringify(semanticHit) };
                            }
                        } catch(e) { console.error('[Cache] Semantic Error:', e.message); }
                    }

                    if (cachedResponse) {
                        console.log(`[Cache Hit] 🎯 Fast AI Cache Response served for: "${text.substring(0, 30)}..."`);
                        try {
                            const parsedHit = JSON.parse(cachedResponse.response_text);
                            aiResult = {
                                reply: parsedHit.reply || cachedResponse.response_text,
                                handover: false,
                                action: null,
                                intel: parsedHit.intel || null,
                                cached: true
                            };
                        } catch(e) {
                            aiResult = { reply: cachedResponse.response_text, handover: false, action: null, cached: true };
                        }
                    } else {
                        // Layer 3: Full AI Generation (Reuse queryEmbedding!)
                        const contextStr = await vectorService.getUnifiedContextWithEmb(text, from, queryEmbedding);

                        // Step 3: Generate Smart Reply
                        aiResult = await aiService.generateAutoReply({
                            context: contextStr,
                            history: enhancedContext.fullContext,
                            userMessage: text,
                            businessName: profile.company_name,
                            customerNumber: from
                        });

                        // Save to Cache if it's a static FAQ browsing query
                        if (aiResult && aiResult.reply && !aiResult.action && queryAnalysis.isStaticFAQ) {
                            try {
                                const detectedIntent = aiResult.detected_intent || (aiResult.intel ? aiResult.intel.detected_intent : 'GENERAL');
                                await vectorService.setSemanticCachedResponse(text, detectedIntent, aiResult, 'default');
                            } catch(e) { console.error('[Cache] Save Error:', e.message); }
                        }
                    }

                    if (aiResult.reply) {
                        const cleanNumber = phoneFormatter.formatNumber(from);
                        const chatId = `${cleanNumber}@c.us`;

                        // 🕒 Adaptive Human-Mimic Delay: Bot Protection (Unified Delay)
                        const wordCount = aiResult.reply.split(/\s+/).length;
                        const thinkingDelay = Math.min(3000, 800 + (wordCount * 80));
                        console.log(`[AI] Calculated mimic delay: ${thinkingDelay}ms for "${cleanNumber}"`);

                        // Handle AI handovers
                        if (aiResult.handover) {
                            await db.updateCustomerAIStatusByNumber(cleanFrom, { handover_requested: 1 });
                            emitToChat(io, 'handover_alert', { number: cleanFrom, name: notifyName });
                            webPush.notify(null, { type: 'handover', chatKey: cleanFrom, tag: `handover-${cleanFrom}`, title: '🙋 কাস্টমার মানুষের সাথে কথা বলতে চান', body: notifyName || cleanFrom }).catch(() => {});
                        }

                        // 🧠 Intelligence Sync: Update global CRM with AI-detected tags/intel
                        if (aiResult.intel) {
                            try {
                                await db.updateCustomerIntel(cleanFrom, aiResult.intel);
                                
                                // 📊 Behavioral Sync Engine: Calculate Scores
                                const customer = await db.getCustomerByNumber(cleanFrom);
                                let interestScore = customer ? (customer.interest_score || 0) : 0;
                                let sensitivityScore = customer ? (customer.price_sensitivity_score || 0) : 0;

                                // Rate Limiting/Bargaining Check
                                if (aiResult.intel.tags?.some((t) => /bargain|discount|cheap|price/i.test(t))) {
                                    sensitivityScore = Math.min(100, sensitivityScore + 15);
                                }
                                
                                // Engagement Check (Interest)
                                if (text.length > 20) interestScore = Math.min(100, interestScore + 5);
                                if (aiResult.intel.lifecycle_stage === 'opportunity') interestScore = Math.min(100, interestScore + 10);

                                await db.updateCustomerMetrics(cleanFrom, {
                                    interest_score: interestScore,
                                    price_sensitivity_score: sensitivityScore
                                });

                                io.emit('contact_updated', { 
                                    number: cleanFrom, 
                                    intel: aiResult.intel,
                                    metrics: { interest_score: interestScore, price_sensitivity_score: sensitivityScore }
                                });
                            } catch (intelErr) {
                                console.error('[AI] Failed to sync intelligence:', intelErr);
                            }
                        }

                        // 📦 Long memory: the chat summary is refreshed in the background every
                        // chatAi.AUTO_SUMMARY_EVERY new messages (the old check compared a 10-message
                        // window with 15, so it never ran). The same summary is the staff "সারাংশ".
                        {
                            setImmediate(() => {
                                chatAi.autoSummarizeIfDue(cleanFrom, (out) => {
                                    emitToChat(io, 'conversation_summary_updated', { chat_key: cleanFrom, at: out.at, source: 'auto' });
                                });
                            });
                        }

                        // Step 4: [INTENT AUTOMATION / ORDER MANAGEMENT] — Phase B-3: AI orders are DRAFTS.
                        // Only items / quantities / address are taken from the AI; prices come from the
                        // catalog, no AI discounts or delivery, nothing is charged or taken from stock until
                        // staff confirm, and the reply never states a total. One draft per message.
                        if (aiResult.action === 'PLACE_ORDER' && aiResult.intel?.extract) {
                            try {
                                const extract = aiResult.intel.extract;
                                const draft = await createAiDraft({
                                    customerNumber: cleanNumber,
                                    customerName: extract.name || notifyName,
                                    address: aiResult.intel.address || extract.address || null,
                                    extract,
                                    sourceMessageId: whatsappId || `msg:${savedMsg.id}`,
                                });
                                if (draft) {
                                    aiResult.reply = draftReplyText(draft.order);
                                    if (!draft.replayed) io.emit('order_created', draft.order);
                                    debugLog(`[OMS] 📝 AI draft #${draft.order.id} for ${cleanNumber}${draft.unmatched.length ? ` (needs review: ${draft.unmatched.join(', ')})` : ''}`);
                                } else {
                                    aiResult.reply = 'আপনার অর্ডারের পণ্যগুলো ঠিক বুঝতে পারিনি। অনুগ্রহ করে পণ্যের নাম ও পরিমাণ আরেকবার লিখবেন? আমাদের টিমও আপনার সাথে যোগাযোগ করবে।';
                                }
                            } catch (orderErr) {
                                console.error('[OMS] Error creating AI draft:', orderErr);
                                aiResult.reply = 'ধন্যবাদ! আপনার অর্ডারের অনুরোধ পেয়েছি। আমাদের টিম যাচাই করে শীঘ্রই মোট বিলসহ মেমো পাঠাবে।';
                            }
                        }

                        if (aiResult.action && aiResult.action !== 'PLACE_ORDER') {
                            const intentMedia = await db.getIntents().then(list => list.find(i => i.intent_tag === aiResult.action));
                            if (intentMedia) {
                                try {
                                    await db.addOutgoingQueue(chatId, null, {
                                        url: intentMedia.media_url,
                                        type: intentMedia.media_type
                                    }, {}, {
                                        customer_number: cleanNumber,
                                        contactName: notifyName,
                                        isMedia: true
                                    });
                                } catch (qErr) {
                                    console.error('[AI Hook] Failed to queue media intent:', qErr.message);
                                }
                                debugLog(`[AI Hook] 📦 Automated Media Queued for intent: ${aiResult.action}`);
                            }
                        }

                        // PRODUCTION-GRADE: Queue response in Outbox for guaranteed delivery
                        setTimeout(async () => {
                            try {
                                await db.addOutgoingQueue(chatId, aiResult.reply, null, {}, {
                                    customer_number: cleanNumber,
                                    contactName: notifyName
                                });
                                debugLog(`[AI Hook] 📦 Message queued for ${cleanNumber}`);
                            } catch (qErr) {
                                console.error('[AI Hook] Failed to queue message:', qErr.message);
                            }
                        }, thinkingDelay);
                        
                        debugLog(`[AI Hook] Smart-Reply for ${cleanNumber}. Handover: ${aiResult.handover}`);
                    }
                }
            }
        } catch (err) {
            console.error('[AI Hook] Error during auto-reply generation. Queuing for retry:', err.message);
            
            // PRODUCTION-GRADE RECOVERY: Save to Retry Queue
            try {
                const contextStr = await vectorService.getUnifiedContext(text, from);
                const enhancedContext = await db.getEnhancedConversationContext(from, 10);
                const profile = await db.getBusinessProfile();
                
                await db.addAIRetryTask(from, text, {
                    context: contextStr,
                    history: enhancedContext.fullContext,
                    userMessage: text,
                    businessName: profile.company_name,
                    customerNumber: from,
                    notifyName: notifyName,
                    receivedAt: timestamp // The anchor for the Hybrid Filter
                });
                console.log(`[AI Hook] 📦 Generation Task saved to Retry Queue for ${from}`);
            } catch (queueErr) {
                console.error('[AI Hook] CRITICAL: Failed to save retry task:', queueErr.message);
            }

            debugLog(`[AI Hook] ❌ Error: ${err.message}`);
        }
    });

    socket.on('service_message_reaction', async (data) => {
        const { whatsappId, reaction, senderId } = data;
        try {
            await db.updateMessageReaction(whatsappId, reaction);
            emitToChat(io, 'message_reaction_update', { whatsapp_id: whatsappId, reaction, sender_id: senderId });
        } catch (err) {
            console.error('Error updating reaction:', err);
        }
    });

    socket.on('service_reaction_result', async (data) => {
        const { success, messageId, reaction } = data;
        if (success) {
            try {
                await db.updateMessageReaction(messageId, reaction);
                emitToChat(io, 'message_reaction_update', { whatsapp_id: messageId, reaction });
            } catch (err) {
                console.error('Error updating reaction result:', err);
            }
        }
    });

    // ── Outgoing message storage (Phase A-7) ───────────────────────────────────────────────
    // message_create / send result / ACK may arrive in any order. Rows are upserted by the real
    // WhatsApp id (UNIQUE), enriched by later events, and status only moves forward. The old
    // "bind this id to the latest row of that number" heuristic is gone: it attached new ids to
    // older rows (e.g. a failed send), after which the new message was never stored.
    socket.on('service_outgoing_message_created', async (data) => {
        const { whatsappId, to, body, ack } = data || {};
        if (data && data.chatKind && data.chatKind !== 'direct') {
            try {
                if (!whatsappId || !data.chatKey || !(await waSources.allowedNow(data.chatKind, data.jid))) return;
                await waSources.storeSourceMessage({
                    chatKind: data.chatKind, chatKey: data.chatKey, text: body, whatsappId, type: 'sent',
                    status: messageStore.STATUS_FROM_ACK(ack || 1),
                    timestamp: data.timestamp ? new Date(data.timestamp * 1000).toISOString() : null,
                });
            } catch (e) { console.error('[Hub] Source outgoing message error:', e.message); }
            return;
        }
        const cleanNumber = phoneFormatter.formatNumber(to);
        if (!whatsappId || !cleanNumber) return; // groups/broadcasts are not stored here
        try {
            const row = await messageStore.upsertSentMessage({
                whatsappId,
                number: cleanNumber,
                text: body,
                status: messageStore.STATUS_FROM_ACK(ack || 1),
                timestamp: data.timestamp ? new Date(data.timestamp * 1000).toISOString() : null,
                sentVia: 'phone', // replaced by staff / ai / campaign when our own send result arrives
            });
            emitToChat(io, 'message_status_update', {
                id: row.id, whatsapp_id: row.whatsappId, whatsappId: row.whatsappId, status: row.status, ack,
            });
        } catch (e) {
            console.error('[Hub] Error in service_outgoing_message_created handler:', e.message);
        }
    });

    socket.on('service_message_ack', async (data) => {
        const { whatsappId, ack } = data || {};
        try {
            const result = await messageStore.applyAck(whatsappId, ack);
            if (!result.changed) return; // unknown yet (buffered) or not an advance: nothing to tell the UI

            await db.updateTemplateAnalyticStatus(whatsappId, result.status);
            emitToChat(io, 'message_status_update', {
                id: result.id, whatsapp_id: whatsappId, whatsappId, status: result.status, ack,
            });
            io.emit('analytics_update', { type: 'status', whatsapp_id: whatsappId, status: result.status });
        } catch (err) {
            console.error('Error updating ack status:', err);
        }
    });

    // --- Enterprise Outbox Status Confirmation ---
    socket.on('service_message_result', async (data) => {
        const { success, whatsappId, error, originalData = {}, notifyName } = data || {};
        const { to, text, contactId, contactName, mediaUrl, mediaType } = originalData;
        settleDashboardSend(originalData.correlationId);
        const timestamp = new Date().toISOString();
        const cleanNumber = phoneFormatter.formatNumber(to);
        const mediaPath = mediaUrl ? `/uploads/${path.basename(mediaUrl)}` : null;

        if (success) {
            // Smart Sync: Use fetched notifyName from WhatsApp if available
            const finalName = notifyName || contactName || 'Unknown';
            try {
                await db.syncCustomer(finalName, cleanNumber);
            } catch (syncErr) { }

            // Extract metadata if it's a specialized type
            const metadata = (mediaType === 'vcard' || mediaType === 'location') ? JSON.stringify(originalData) : null;

            debugLog(`[Server] Success result. campaignId: ${originalData.campaignId}`);
            let result;
            try {
                result = await messageStore.upsertSentMessage({
                    whatsappId,
                    number: cleanNumber,
                    text,
                    status: 'sent',
                    timestamp,
                    mediaPath,
                    mediaType,
                    quotedMsg: originalData.quotedText || (originalData.quotedMessageId ? '(Quoted Message)' : null),
                    metadata,
                    campaignId: originalData.campaignId || null,
                    correlationId: originalData.correlationId || null,
                    sentBy: originalData.sentBy || null,
                    sentVia: originalData.sentVia || (originalData.campaignId ? 'campaign' : (data.queueId ? 'ai' : null)),
                });
            } catch (storeErr) {
                console.error('[Hub] Failed to store sent message:', storeErr.message);
                return;
            }

            // Record in Template Analytics if applicable
            if (originalData.templateId) {
                try {
                    await db.addTemplateAnalytic(originalData.templateId, result.id, result.whatsappId);
                    io.emit('analytics_update', { type: 'sent', templateId: originalData.templateId });
                } catch (anaErr) {
                    console.error('[Hub] Analytics Record Error:', anaErr);
                }
            }

            emitToChat(io, 'message-sent', {
                to: cleanNumber, text, contactId, contactName: finalName, id: result.id, timestamp, whatsapp_id: result.whatsappId,
                status: result.status,
                media_path: mediaPath, media_type: mediaType,
                quotedMsg: originalData.quotedText || (originalData.quotedMessageId ? '(Replying...)' : null),
                metadata: metadata,
                correlationId: originalData.correlationId || null
            });

            // --- Outbox Cleanup ---
            if (data.queueId) {
                try {
                    await db.deleteFromOutbox(data.queueId);
                    debugLog(`[Outbox] ✅ Entry ${data.queueId} cleared from queue.`);
                } catch (qErr) {
                    console.error('[Outbox] Failed to clear entry:', qErr);
                }
            }
            // Removed redundant new_message emit to prevent UI duplication
        } else {
            console.error('Service send error:', error);
            debugLog(`[Server] Error callback. campaignId: ${originalData.campaignId}`);
            const errorText = typeof error === 'string' ? error : (error?.message || 'Unknown Error');
            let failedRow = null;
            if (cleanNumber) {
                try {
                    failedRow = await chatActions.storeFailedSend({
                        number: cleanNumber, text, mediaPath, mediaType, error: errorText,
                        correlationId: originalData.correlationId || null, campaignId: originalData.campaignId || null,
                    });
                } catch (e) { console.error('[Hub] Could not store failed send:', e.message); }
            }
            emitToChat(io, 'message-error', {
                to: cleanNumber || to, error: errorText, correlationId: originalData.correlationId || null,
                id: failedRow ? failedRow.id : null, text, timestamp: failedRow ? failedRow.timestamp : timestamp,
            });

            // --- Outbox Status Recovery & Retry Strategy ---
            if (data.queueId) {
                try {
                    const errorMsg = typeof error === 'string' ? error : (error?.message || 'Unknown');
                    const nonRetryable = ['Malformed Chat ID', 'Invalid Target Chat ID', 'not on WhatsApp', 'No LID for user'];
                    const isPermanent = nonRetryable.some(nr => errorMsg.toLowerCase().includes(nr.toLowerCase()));
                    await db.updateOutboxStatus(data.queueId, 'failed', errorMsg, isPermanent);
                    debugLog(`[Outbox] ❌ Entry ${data.queueId} marked as failed (permanent: ${isPermanent}).`);
                } catch (qErr) {
                    console.error('[Outbox] Failed to update fail status:', qErr);
                }
            }

        }
    });

    // --- FROM DASHBOARD ---
    socket.on('send-message', async (data = {}) => {
        const { to, text, mediaUrl, mediaType, quotedMessageId, attachments = [], templateId } = data;
        const cleanNumber = phoneFormatter.formatNumber(to);
        let chatId = `${cleanNumber}@c.us`;
        // The browser shows the message at once (pending) and matches every answer by this id
        const correlationId = chatActions.cleanCorrelationId(data.correlationId) || require('crypto').randomUUID();
        const failNow = async (error) => {
            let stored = null;
            try {
                stored = await chatActions.storeFailedSend({
                    number: cleanNumber, text, mediaPath: mediaUrl ? `/uploads/${path.basename(mediaUrl)}` : null,
                    mediaType, error, correlationId,
                });
            } catch (e) { console.error('[Hub] Could not store failed send:', e.message); }
            emitToChat(io, 'message-error', {
                to: cleanNumber || to, error, correlationId, id: stored ? stored.id : null,
                text, timestamp: stored ? stored.timestamp : new Date().toISOString(),
            });
        };

        // Re-send of a failed message: the failed copy is replaced by this new attempt
        if (data.retryOf) {
            try {
                if (await chatActions.removeFailedForRetry(data.retryOf, socket.user && socket.user.userId)) {
                    emitToChat(io, 'message_deleted', { id: parseInt(data.retryOf, 10), whatsappId: null });
                }
            } catch (e) { console.error('[Hub] Retry clean-up error:', e.message); }
        }

        // Group chat (switched on in Settings): reply into the group; switched-off groups get nothing
        const groupSource = await waSources.sourceByKey(String(to || '').replace(/[^\d-]/g, ''));
        if (groupSource && groupSource.kind === 'group') {
            if (!(await waSources.allowedNow('group', groupSource.jid))) {
                emitToChat(io, 'message-error', { to, error: 'This WhatsApp group is switched off in Settings.', correlationId });
                return;
            }
            chatId = groupSource.jid;
        }

        // Nothing would carry the message: say so now instead of leaving it waiting forever
        const workerOnline = (io.sockets.adapter.rooms.get(SERVICE_ROOM) || new Set()).size > 0;
        if (!workerOnline || waStatus.state !== 'ready') {
            await failNow(workerOnline ? 'WhatsApp is not connected right now.' : 'The WhatsApp service is not running.');
            return;
        }
        const hasMedia = !!mediaUrl || (Array.isArray(attachments) && attachments.length > 0);
        dashboardSends.set(correlationId, setTimeout(() => {
            dashboardSends.delete(correlationId);
            emitToChat(io, 'message_send_unconfirmed', { to: cleanNumber || to, correlationId });
        }, hasMedia ? DASHBOARD_MEDIA_SEND_TIMEOUT_MS : DASHBOARD_SEND_TIMEOUT_MS));

        let finalText = text;
        /* Button formatting logic removed */

        const options = {};
        if (mediaType && mediaType.startsWith('audio/')) {
            options.sendAudioAsVoice = true;
        } else if (finalText && finalText.trim()) {
            options.caption = finalText;
        }

        let finalAttachments = attachments;
        // Map uploads path for attachments
        if (finalAttachments.length > 0) {
            finalAttachments = finalAttachments.map(att => ({
                ...att,
                url: att.url.startsWith('/uploads/') ? `uploads/${path.basename(att.url)}` : att.url,
                type: att.type,
                caption: att.caption
            }));
        }

        emitToService(io, 'service_send_message', {
            correlationId,
            sentBy: socket.user ? socket.user.userId : null,
            sentVia: 'staff',
            chatId, text: finalText, options,
            mediaPath: mediaUrl ? `uploads/${path.basename(mediaUrl)}` : null,
            to: cleanNumber, contactId: data.contactId, contactName: data.contactName, mediaUrl, mediaType,
            quotedMessageId,
            quotedText: data.quotedText,
            attachments: finalAttachments,
            templateId, // Pass templateId along to be saved on result
            city: data.city,
            companyName: data.companyName,
            address: data.address,
            email: data.email,
            lastPurchase: data.lastPurchase
        });
    });

    socket.on('chat-typing', (data = {}) => {
        const chatKey = String((data && data.chatKey) || '').slice(0, 60);
        if (!chatKey || !socket.user) return;
        socket.to(CHAT_ROOM).emit('agent_typing', { chatKey, userId: socket.user.userId, name: socket.user.name || 'Staff' });
    });

    socket.on('send-reaction', (data) => {
        const { whatsappId, reaction } = data;
        emitToService(io, 'service_send_reaction', { messageId: whatsappId, reaction });
    });

    socket.on('update_execution_delays', (data) => {
        const { campaignId, delayMinMs, delayMaxMs } = data;
        // I-4: this used to call an undefined `scheduler` variable and threw on every event
        updateCampaignDelay(campaignId, delayMinMs, delayMaxMs);
    });

    /* Carousel events removed */

    socket.on('restart-service', async (data) => {
        console.log('[Hub] Requesting WA-Service restart. Data:', data);
        if (data.clearSession) {
            try { await db.clearConnectedAccount(); } catch (e) { }
            waStatus.accountInfo = null;
        }
        emitToService(io, 'service_restart', data);
    });

    // --- SYNC HUB ---
    socket.on('sync-contacts', (data) => {
        const mode = data?.mode || 'all';
        const groupId = data?.groupId;
        console.log(`[Hub] Requesting ${mode} contact sync from service${groupId ? ` for group ${groupId}` : ''}`);
        emitToService(io, 'service_sync_contacts', { mode, groupId });
    });

    socket.on('fetch-more-history', async (data) => {
        const { chatId, lastMsgId, limit = 30 } = data;

        // Safety check to prevent "No LID" error from invalid identifiers
        if (!chatId || typeof chatId !== 'string' || chatId.length < 5 || chatId === 'status@broadcast' || /^[a-zA-Z]+$/.test(chatId)) {
            console.warn(`[Hub] Invalid chatId provided for history fetch: ${chatId || 'undefined'}`);
            socket.emit('history_loaded', { chatId, rawChatId: data?.rawChatId || chatId, messages: [] });
            return;
        }

        const cleanNumber = phoneFormatter.formatNumber(chatId);
        const histSource = await waSources.sourceByKey(String(chatId).replace(/[^\d-]/g, '')).catch(() => null);
        if (histSource && !(await waSources.allowedNow(histSource.kind, histSource.jid))) {
            socket.emit('history_loaded', { chatId: cleanNumber, rawChatId: data?.rawChatId || chatId, messages: [] });
            return;
        }
        console.log(`[Hub] Requesting more history for ${cleanNumber} (Last ID: ${lastMsgId})`);

        try {
            let beforeTimestamp = data.beforeTimestamp || null;
            let waLastMsgId = lastMsgId;

            if (lastMsgId) {
                try {
                    let msgRow = null;
                    const isNumeric = !isNaN(Number(lastMsgId)) && /^\d+$/.test(String(lastMsgId).trim());
                    if (isNumeric) {
                        msgRow = await db.getMessageById(Number(lastMsgId));
                    } else {
                        msgRow = await new Promise(r => {
                            db.get('SELECT * FROM messages WHERE whatsapp_id = ? LIMIT 1', [String(lastMsgId)], (e, row) => r(row));
                        });
                    }

                    if (msgRow) {
                        if (msgRow.timestamp) beforeTimestamp = msgRow.timestamp;
                        if (msgRow.whatsapp_id && !msgRow.whatsapp_id.startsWith('WA_SENT_')) {
                            waLastMsgId = msgRow.whatsapp_id;
                        } else {
                            // Find closest real whatsapp_id before or at this timestamp
                            const realRow = await new Promise(r => {
                                db.get(`
                                    SELECT whatsapp_id, timestamp FROM messages 
                                    WHERE number = ? AND whatsapp_id IS NOT NULL AND whatsapp_id NOT LIKE 'WA_SENT_%' AND timestamp <= ?
                                    ORDER BY timestamp DESC, id DESC LIMIT 1
                                `, [cleanNumber, msgRow.timestamp || new Date().toISOString()], (e, row) => r(row));
                            });
                            if (realRow?.whatsapp_id) {
                                waLastMsgId = realRow.whatsapp_id;
                            }
                        }
                    }
                } catch (e) {}
            }

            // Priority 1: Check Local Database for fast response
            const localHistory = await db.getChatHistory(cleanNumber, lastMsgId, limit);

            if (localHistory && localHistory.length > 0) {
                console.log(`[Hub] Found ${localHistory.length} messages in local DB for ${cleanNumber}`);
                socket.emit('history_loaded', { chatId: cleanNumber, rawChatId: data.rawChatId || chatId, messages: localHistory });
            }

            // When scrolling up (lastMsgId provided), if local DB already has sufficient older messages, no need to query WA Service yet
            if (lastMsgId && localHistory && localHistory.length >= limit) {
                return;
            }

            // Priority 2: Request from WhatsApp Service (to sync latest messages or fetch older WhatsApp backlog)
            console.log(`[Hub] Syncing history with WA service for ${cleanNumber}${waLastMsgId ? ' before ' + waLastMsgId : (beforeTimestamp ? ' before ' + beforeTimestamp : ' (latest)')}`);
            emitToService(io, 'service_fetch_more_history', { 
                ...data, 
                chatId: cleanNumber, 
                rawChatId: data.rawChatId || chatId, 
                lastMsgId: waLastMsgId, 
                beforeTimestamp, 
                limit: Math.max(limit, 40),
                // groups: the worker opens the group itself instead of resolving a phone number
                ...(histSource ? { jid: histSource.jid, chatKind: histSource.kind } : {}),
            });
        } catch (err) {
            console.error('[Hub] Local history fetch error:', err);
            // Fallback to service on error
            emitToService(io, 'service_fetch_more_history', { ...data, chatId: cleanNumber, rawChatId: data.rawChatId || chatId });
        }
    });

    // --- Direct Chat Inspector Relay ---
    socket.on('direct_inspect_chat', (data) => emitToService(io, 'service_direct_inspect_chat', data));
    // Debug inspection output only goes to SuperAdmins (the request side is superadmin-only too)
    socket.on('service_direct_inspect_chat_result', (data) => io.to('role:superadmin').emit('direct_inspect_chat_result', data));

    // --- Process Relay ---
    socket.on('process_start', (data) => io.emit('process_start', data));
    socket.on('process_update', (data) => io.emit('process_update', data));
    socket.on('process_end', (data) => io.emit('process_end', data));

    // --- Scheduler Message ACK relay ---
    // whatsapp-service emits scheduler_msg_sent/error, we forward to schedulerBus
    socket.on('scheduler_msg_sent', (data) => {
        schedulerBus.emit('scheduler_msg_sent', data);
    });
    socket.on('scheduler_msg_error', (data) => {
        schedulerBus.emit('scheduler_msg_error', data);
    });
    // Also relay via service_message_result for scheduler-tracked messages
    socket.on('service_message_result', (data) => {
        if (data?.originalData?.schedulerTracked && data?.originalData?.reqId) {
            if (data.success) {
                schedulerBus.emit('scheduler_msg_sent', { reqId: data.originalData.reqId });
            } else {
                schedulerBus.emit('scheduler_msg_error', { reqId: data.originalData.reqId, error: data.error || 'Send failed' });
            }
        }
    });

    // --- Scheduled Campaign Relay ---
    // Relay real-time status updates to all frontend clients
    socket.on('scheduled_campaign_update', (data) => io.emit('scheduled_campaign_update', data));

    socket.on('service_contacts_sync_result', async (data) => {
        if (!data.success) {
            io.emit('process_end', { status: 'failed', message: `Sync failed: ${data.error}` });
            return console.error('[Hub] Contact sync failed:', data.error);
        }

        const processId = `sync_${Date.now()}`;
        cancelledProcesses.delete(processId);
        io.emit('process_start', { id: processId, title: 'Syncing Contacts', total: data.contacts.length * 2 });

        console.log(`[Hub] Received ${data.contacts.length} contacts for sync`);

        try {
            const totalFetched = data.contacts.length;
            for (let i = 0; i < data.contacts.length; i++) {
                if (cancelledProcesses.has(processId)) {
                    cancelledProcesses.delete(processId);
                    io.emit('process_end', { status: 'failed', message: 'Sync cancelled by user.' });
                    return;
                }

                const contact = data.contacts[i];
                const result = await db.syncCustomer(contact.name, contact.number);
                if (data.groupId && result.id) {
                    await db.addContactToGroup(result.id, data.groupId);
                }

                // Emit progress (Saving Phase: N+1 to 2N)
                io.emit('process_update', {
                    message: `Saving: ${contact.name} 💾`,
                    type: 'success',
                    current: totalFetched + i + 1
                });
            }
            io.emit('sync_status', { type: 'contacts', success: true, count: data.contacts.length });
            io.emit('process_end', { status: 'completed', message: `Successfully synced and saved ${data.contacts.length} contacts!` });
        } catch (err) {
            console.error('[Hub] Contact DB sync error:', err);
            io.emit('process_end', { status: 'failed', message: `DB Sync failed: ${err.message}` });
        }
    });

    socket.on('service_history_result', async (data) => {
        const { success, chatId, messages, error } = data;
        const cleanNumber = phoneFormatter.formatNumber(chatId) || chatId;
        if (!success) return emitToChat(io, 'history_error', { chatId: cleanNumber, error });

        console.log(`[Hub] Received ${messages.length} messages for chat ${cleanNumber}`);

        if (data.chatKind && data.chatKind !== 'direct') {
            try {
                const saved = [];
                for (const msg of messages) {
                    if (!msg.text || isTooOld(msg.timestamp)) continue;
                    const fromMe = !!msg.fromMe;
                    const senderNumber = fromMe ? null : (msg.authorNumber ? (phoneFormatter.formatNumber(msg.authorNumber) || msg.authorNumber) : null);
                    const row = await waSources.storeSourceMessage({
                        chatKind: data.chatKind, chatKey: cleanNumber, text: msg.text, whatsappId: msg.whatsappId,
                        type: fromMe ? 'sent' : 'received', status: msg.status || (fromMe ? 'sent' : 'read'),
                        timestamp: typeof msg.timestamp === 'number' ? new Date(msg.timestamp * 1000).toISOString() : msg.timestamp,
                        senderNumber, senderName: msg.authorName || null,
                    });
                    if (row) saved.push({ ...row, phone: cleanNumber, sender_customer_name: await waSources.customerNameFor(senderNumber) });
                }
                emitToChat(io, 'history_loaded', { chatId: cleanNumber, rawChatId: data.rawChatId || chatId, messages: saved, hasOlderOnPhone: !!data.hasOlderOnPhone });
            } catch (e) { console.error('[Hub] Group history store error:', e.message); }
            return;
        }

        try {
            const savedMessages = [];
            for (const msg of messages) {
                if (isTooOld(msg.timestamp)) continue; // outside the retention window (Q6)
                let mediaPath = null;
                if (msg.media) {
                    // Phase A-5 (C-4): server-generated name, never the payload's filename
                    const filename = storedFilename(msg.media.mimetype);
                    const fullPath = path.join(UPLOADS_DIR, filename);
                    await fs.promises.writeFile(fullPath, msg.media.data, 'base64');
                    mediaPath = `/uploads/${filename}`;
                }

                const timestamp = typeof msg.timestamp === 'number' 
                    ? new Date(msg.timestamp * 1000).toISOString() 
                    : (msg.timestamp || new Date().toISOString());
                const msgType = msg.type || (msg.fromMe ? 'sent' : 'received');
                const status = msg.status || (msgType === 'sent' ? 'sent' : 'read');

                if (!msg.text && !msg.media && !mediaPath) continue;

                const result = await db.addMessage(
                    cleanNumber,
                    msg.text,
                    timestamp,
                    status,
                    msgType,
                    msg.whatsappId,
                    mediaPath,
                    msg.media ? msg.media.mimetype : (msg.mediaType || null)
                );

                if (!result || result.skipped) continue;

                const savedId = result?.id || null;
                const msgAck = msg.ack !== undefined ? msg.ack : (msg.fromMe ? (status === 'read' ? 3 : (status === 'delivered' ? 2 : 1)) : 3);
                savedMessages.push({
                    ...msg,
                    id: savedId,
                    number: cleanNumber,
                    phone: cleanNumber,
                    timestamp,
                    status,
                    ack: msgAck,
                    media_path: mediaPath,
                    media_type: msg.media ? msg.media.mimetype : (msg.mediaType || null)
                });
            }

            emitToChat(io, 'history_loaded', { chatId: cleanNumber, rawChatId: data.rawChatId || chatId, messages: savedMessages, hasOlderOnPhone: !!data.hasOlderOnPhone });
        } catch (err) {
            console.error('[Hub] History DB sync error:', err);
        }
    });

    // --- Active Inbox Chats Sync Engine ---
    socket.on('get-inbox-chats', (data) => {
        // In-flight guard: one inbox sync at a time (the UI asks on mount AND on connect)
        if (Date.now() - inboxRequestAt < 15000) return;
        // Cooldown: a sync that finished < 60 s ago is reused (the manual Sync button sends force)
        if (!(data && data.force) && Date.now() - inboxCompletedAt < INBOX_COOLDOWN_MS) {
            socket.emit('inbox_chats_loaded', { count: lastInboxChats.length, cached: true });
            return;
        }
        console.log(`[Hub] Inbox sync requested by a user${data && data.force ? ' (manual)' : ''}`);
        requestInboxSync(false);
    });

    socket.on('request-older-history', async (data = {}) => {
        const chatKey = String(data.chatId || '').replace(/[^\d-]/g, '');
        const answer = (status, message) => socket.emit('older_history_status', { chatId: chatKey, status, message });
        if (!chatKey) return answer('error', 'Unknown chat');
        if (waStatus.state !== 'ready') return answer('error', 'WhatsApp is not connected.');
        const now = Date.now();
        if (now - (olderHistoryLastByChat.get(chatKey) || 0) < OLDER_HISTORY_PER_CHAT_MS) {
            return answer('limited', 'Please wait a minute before asking the phone again for this chat.');
        }
        olderHistoryWindow = olderHistoryWindow.filter((t) => now - t < 60 * 60 * 1000);
        if (olderHistoryWindow.length >= OLDER_HISTORY_PER_HOUR) {
            return answer('limited', `At most ${OLDER_HISTORY_PER_HOUR} phone history requests per hour.`);
        }
        const source = await waSources.sourceByKey(chatKey).catch(() => null);
        if (source && !(await waSources.allowedNow(source.kind, source.jid))) return answer('error', 'This source is switched off.');
        olderHistoryLastByChat.set(chatKey, now);
        olderHistoryWindow.push(now);
        answer('requested', 'Asking the phone for older messages…');
        emitToService(io, 'service_request_older_history', {
            chatId: chatKey, ...(source ? { jid: source.jid } : {}), requestId: `${chatKey}:${now}`,
        });
    });

    socket.on('service_delete_result', (data = {}) => {
        const waiting = deleteRequests.get(data.whatsappId);
        if (!waiting) return;
        deleteRequests.delete(data.whatsappId);
        waiting.forEach((done) => done(data));
    });

    socket.on('service_media_result', (data = {}) => {
        const done = mediaRequests.get(data.requestId);
        if (done) { mediaRequests.delete(data.requestId); done(data); }
    });

    socket.on('service_older_history_result', (data = {}) => {
        const chatKey = String(data.chatId || '');
        const messages = {
            done: 'Older messages arrived from the phone.',
            pending: 'The phone has not answered yet (is it online?). Try again in a minute.',
            end: 'This is the beginning of the chat.',
            unavailable: 'This WhatsApp Web version cannot fetch older messages.',
            error: data.reason || 'Could not fetch older messages.',
        };
        emitToChat(io, 'older_history_status', { chatId: chatKey, status: data.status || 'error', message: messages[data.status] || messages.error });
    });

    socket.on('service_sources_result', async (data) => {
        try {
            const added = await waSources.upsertSeen((data && data.sources) || []);
            if (added) console.log(`[Hub] WhatsApp sources: ${added} new group(s)/channel(s) registered (switched OFF).`);
            io.emit('wa_sources_changed');
        } catch (e) {
            console.error('[Hub] Could not store WhatsApp sources:', e.message);
        } finally {
            sourceRefreshWaiters.forEach((done) => done());
            sourceRefreshWaiters.clear();
        }
    });

    socket.on('service_inbox_chats_result', async (data) => {
        const { success, error } = data;
        inboxRequestAt = 0;
        // 1:1 chats only: a group must never become a customer (recognised by jid, not by isGroup)
        const chats = Array.isArray(data.chats)
            ? data.chats.filter((c) => !String(c.chatId || '').endsWith('@g.us') && !looksLikeGroupKey(c.phone))
            : null;
        if (!success || !Array.isArray(chats)) {
            emitToChat(io, 'inbox_chats_error', { error: error || 'Failed to fetch chats' });
            return;
        }

        try {
            // Thread metadata only: a WhatsApp chat is a conversation, not a customer (customers are
            // created by real incoming messages, orders or the contact sync)
            const written = await conversations.upsertThreads(chats.map((chat) => ({
                chatKey: chat.phone,
                jid: chat.chatId,
                name: chat.name,
                lastActivityAt: (chat.lastMessage && chat.lastMessage.timestamp) || chat.timestamp,
                preview: chat.lastMessage ? chat.lastMessage.body : null,
                direction: chat.lastMessage ? (chat.lastMessage.fromMe ? 'out' : 'in') : null,
                unread: chat.unreadCount,
                archived: chat.archived,
                pinned: chat.pinned,
            })));
            console.log(`[Hub] 📥 Inbox: ${written} conversation(s) updated${data.since ? ' (delta)' : ` (full sync, ${data.total ?? chats.length} chats on the phone)`}.`);
            lastThreadSyncSec = Math.floor(Date.now() / 1000);
            inboxCompletedAt = Date.now();
            lastInboxChats = chats;
            emitToChat(io, 'inbox_chats_loaded', { count: chats.length, delta: !!data.since });
            io.emit('data_refreshed');
        } catch (err) {
            console.error('[Hub] Error processing inbox chats:', err);
        }
    });
});

// --- Media re-download: a stored message whose file is missing (e.g. it failed when it arrived) ---
app.post('/api/messages/:id/download-media', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        const { rows } = await require('./core/database/db-pg').query(
            'SELECT id, number, whatsapp_id, media_path, media_type, chat_kind FROM messages WHERE id = $1', [id]
        );
        const msg = rows[0];
        if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
        if (msg.media_path) return res.json({ success: true, media_path: msg.media_path, media_type: msg.media_type, already: true });
        if (!msg.whatsapp_id || !/^(true|false)_/.test(msg.whatsapp_id)) {
            return res.status(400).json({ success: false, error: 'This message has no complete WhatsApp id; its media cannot be fetched.' });
        }
        if (waStatus.state !== 'ready') return res.status(503).json({ success: false, error: 'WhatsApp is not connected.' });

        const requestId = `media:${id}:${Date.now()}`;
        const result = await new Promise((resolve) => {
            const timer = setTimeout(() => { mediaRequests.delete(requestId); resolve({ ok: false, error: 'WhatsApp did not answer in time.' }); }, MEDIA_REQUEST_TIMEOUT_MS);
            mediaRequests.set(requestId, (r) => { clearTimeout(timer); resolve(r); });
            emitToService(io, 'service_download_media', { requestId, whatsappId: msg.whatsapp_id });
        });
        if (!result.ok || !result.media || !result.media.data) {
            return res.status(422).json({ success: false, error: result.error || 'Media is no longer available on WhatsApp.' });
        }
        const filename = storedFilename(result.media.mimetype);
        await fs.promises.writeFile(path.join(UPLOADS_DIR, filename), result.media.data, 'base64');
        const mediaPath = `/uploads/${filename}`;
        const mediaType = String(result.media.mimetype || msg.media_type || '').slice(0, 50) || null;
        await require('./core/database/db-pg').query('UPDATE messages SET media_path = $2, media_type = $3 WHERE id = $1', [id, mediaPath, mediaType]);
        emitToChat(io, 'message_media_updated', { id, whatsapp_id: msg.whatsapp_id, number: msg.number, media_path: mediaPath, media_type: mediaType });
        res.json({ success: true, media_path: mediaPath, media_type: mediaType });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// --- Conversations (inbox list): newest activity first, keyset pagination, server-side search ---
app.get('/api/conversations', async (req, res) => {
    try {
        const { cursor, limit, search, kind, filter, view } = req.query;
        const rules = view ? (await chatViews.getView(view, req.user?.userId)).rules : null;
        res.json({ success: true, ...(await conversations.listConversations({ cursor, limit, search, kind, filter, userId: req.user?.userId, rules })) });
    } catch (e) { res.status(e.status || 500).json({ success: false, error: e.message }); }
});

app.post('/api/conversations/:key/read', async (req, res) => {
    try {
        res.json({ success: true, updated: await conversations.markRead(req.params.key) });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ─── Team inbox (message-section Phase 2) ────────────────────────────────────────────────
const workspaceFail = (res, e) => {
    const status = e && (e.status || (e instanceof chatWorkspace.WorkspaceError ? 400 : 500)) || 500;
    // before migration 1765497600000_chat_workspace the new columns / table do not exist yet
    const missing = e && e.code === '42703' || (e && e.code === '42P01');
    res.status(missing ? 503 : status).json({ success: false, error: missing ? 'Run the database migration first (chat workspace).' : e.message });
};

app.get('/api/chat/agents', async (req, res) => {
    try { res.json({ success: true, agents: await chatWorkspace.listAgents() }); } catch (e) { workspaceFail(res, e); }
});

app.put('/api/conversations/:key/assign', async (req, res) => {
    try {
        const row = await chatWorkspace.assign({ chatKey: req.params.key, assigneeId: req.body ? req.body.userId : null, actor: req.user });
        emitToChat(io, 'conversation_updated', { chat_key: row.chat_key, assigned_to: row.assigned_to, assignee_name: row.assignee_name, by: req.user.name || null });
        if (row.assigned_to && row.assigned_to !== req.user.userId) {
            webPush.notify([row.assigned_to], {
                type: 'assigned', chatKey: row.chat_key, tag: `assigned-${row.chat_key}`,
                title: 'আপনাকে একটা চ্যাট দেওয়া হয়েছে', body: `${req.user.name || 'Manager'} → ${row.chat_key}`,
            }).catch(() => {});
        }
        res.json({ success: true, ...row });
    } catch (e) { workspaceFail(res, e); }
});

app.get('/api/conversations/:key/notes', async (req, res) => {
    try { res.json({ success: true, notes: await chatWorkspace.listNotes(req.params.key) }); } catch (e) { workspaceFail(res, e); }
});

app.post('/api/conversations/:key/notes', async (req, res) => {
    try {
        const note = await chatWorkspace.addNote({ chatKey: req.params.key, body: req.body && req.body.body, actor: req.user });
        emitToChat(io, 'chat_note_added', note);
        res.json({ success: true, note });
    } catch (e) { workspaceFail(res, e); }
});

app.delete('/api/chat-notes/:id', async (req, res) => {
    try {
        const note = await chatWorkspace.deleteNote({ id: req.params.id, actor: req.user });
        emitToChat(io, 'chat_note_deleted', { id: note.id, chat_key: note.chat_key });
        res.json({ success: true });
    } catch (e) { workspaceFail(res, e); }
});

app.put('/api/conversations/:key/snooze', async (req, res) => {
    try {
        const row = await chatWorkspace.snooze({ chatKey: req.params.key, until: req.body && req.body.until, note: req.body && req.body.note, actor: req.user });
        emitToChat(io, 'conversation_updated', { chat_key: row.chat_key, snoozed_until: row.snoozed_until, snooze_note: row.snooze_note });
        res.json({ success: true, ...row });
    } catch (e) { workspaceFail(res, e); }
});

app.get('/api/messages/search', async (req, res) => {
    try {
        res.json({ success: true, results: await chatWorkspace.searchMessages({ q: req.query.q, chatKey: req.query.chat || null, limit: req.query.limit }) });
    } catch (e) { workspaceFail(res, e); }
});

// Follow-up reminders: due chats come back to the inbox and staff get a reminder
const runChatReminderTick = async () => {
    if (!(await conversations.hasWorkspaceColumns())) return [];
    const due = await chatWorkspace.takeDueReminders();
    due.forEach((r) => {
        emitToChat(io, 'conversation_updated', { chat_key: r.chat_key, snoozed_until: null, snooze_note: null });
        emitToChat(io, 'chat_reminder_due', { chat_key: r.chat_key, name: r.name, note: r.note, user_id: r.user_id });
        webPush.notify(r.user_id ? [r.user_id] : null, {
            type: 'reminder', chatKey: r.chat_key, tag: `reminder-${r.chat_key}`,
            title: `⏰ রিমাইন্ডার: ${r.name}`, body: r.note || 'এই চ্যাটে ফিরে যাওয়ার সময় হয়েছে',
        }).catch(() => {});
    });
    return due;
};
app.runChatReminderTick = runChatReminderTick; // tests
if (process.env.NODE_ENV !== 'test') {
    setInterval(() => { runChatReminderTick().catch((e) => console.error('[Reminders]', e.message)); }, 30 * 1000);
}

// ─── Saved inbox filters (message-section Phase 4) ────────────────────────────────────────
const viewFail = (res, e) => {
    const missing = e && (e.code === '42P01' || e.code === '42703');
    const status = missing ? 503 : (e && e.status) || 500;
    if (status === 500) console.error('[ChatViews]', e && e.message);
    res.status(status).json({ success: false, error: missing ? 'Run the database migration first (chat views).' : e.message });
};
app.get('/api/chat-views', async (req, res) => {
    try { res.json({ success: true, ...(await chatViews.listViews(req.user.userId)) }); } catch (e) { viewFail(res, e); }
});
app.post('/api/chat-views/preview', async (req, res) => {
    try { res.json({ success: true, count: await chatViews.countMatches({ rules: req.body && req.body.rules, userId: req.user.userId }) }); } catch (e) { viewFail(res, e); }
});
app.post('/api/chat-views', async (req, res) => {
    try {
        const b = req.body || {};
        const view = await chatViews.createView({ actor: req.user, name: b.name, icon: b.icon, rules: b.rules, shared: b.shared });
        if (view.shared) emitToChat(io, 'chat_views_changed', { by: req.user.userId });
        res.json({ success: true, view });
    } catch (e) { viewFail(res, e); }
});
app.put('/api/chat-views/:id', async (req, res) => {
    try {
        const b = req.body || {};
        const view = await chatViews.updateView({ id: req.params.id, actor: req.user, name: b.name, icon: b.icon, rules: b.rules });
        if (view.shared) emitToChat(io, 'chat_views_changed', { by: req.user.userId });
        res.json({ success: true, view });
    } catch (e) { viewFail(res, e); }
});
app.delete('/api/chat-views/:id', async (req, res) => {
    try {
        const out = await chatViews.deleteView({ id: req.params.id, actor: req.user });
        if (out.shared) emitToChat(io, 'chat_views_changed', { by: req.user.userId });
        res.json({ success: true });
    } catch (e) { viewFail(res, e); }
});
app.put('/api/chat-views-order', async (req, res) => {
    try { res.json({ success: true, ...(await chatViews.reorderViews({ actor: req.user, ids: req.body && req.body.ids })) }); } catch (e) { viewFail(res, e); }
});
app.put('/api/chat-views-prefs', async (req, res) => {
    try { res.json({ success: true, ...(await chatViews.savePrefs({ actor: req.user, hiddenBuiltins: req.body && req.body.hiddenBuiltins })) }); } catch (e) { viewFail(res, e); }
});

// ─── Response-time report (managers) ──────────────────────────────────────────────────────
app.get('/api/reports/chat-sla', async (req, res) => {
    try { res.json({ success: true, ...(await chatSla.report({ days: req.query.days, tzOffsetMin: req.query.tz })) }); } catch (e) {
        console.error('[SLA]', e.message);
        res.status(500).json({ success: false, error: e.message });
    }
});

// ─── Browser push (PWA) ───────────────────────────────────────────────────────────────────
app.get('/api/push/public-key', async (req, res) => {
    try { res.json({ success: true, publicKey: await webPush.publicKey() }); } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});
app.post('/api/push/subscribe', async (req, res) => {
    try {
        res.json({ success: true, ...(await webPush.subscribe({ userId: req.user.userId, subscription: req.body && req.body.subscription, userAgent: req.headers['user-agent'] })) });
    } catch (e) { viewFail(res, e); }
});
app.post('/api/push/unsubscribe', async (req, res) => {
    try { res.json({ success: true, ...(await webPush.unsubscribe({ userId: req.user.userId, endpoint: req.body && req.body.endpoint })) }); } catch (e) { viewFail(res, e); }
});

// ─── Chat AI for staff (message-section Phase 3, on demand) ──────────────────────────────
const chatAiFail = (res, e) => {
    if (e instanceof chatAi.ChatAiError) return res.status(e.status).json({ success: false, error: e.message });
    const msg = String((e && e.message) || e);
    if (/No AI API configurations|AI System Exhausted/i.test(msg)) {
        return res.status(503).json({ success: false, error: 'AI is not available right now (check the AI keys in Settings).' });
    }
    console.error('[ChatAI]', msg);
    return res.status(500).json({ success: false, error: msg });
};

app.post('/api/conversations/:key/ai/suggest', async (req, res) => {
    try {
        const key = String(req.params.key);
        const last = await require('./core/database/db-pg').query(
            "SELECT text FROM messages WHERE number = $1 AND type = 'received' AND coalesce(text, '') <> '' ORDER BY timestamp DESC NULLS LAST, id DESC LIMIT 1", [key]
        );
        const profile = await db.getBusinessProfile().catch(() => ({}));
        let businessContext = '';
        try { businessContext = await vectorService.getUnifiedContext((last.rows[0] && last.rows[0].text) || '', key); } catch (e) { /* replies without context */ }
        const suggestions = await chatAi.suggestReplies({ chatKey: key, businessContext, businessName: profile && profile.company_name });
        res.json({ success: true, suggestions });
    } catch (e) { chatAiFail(res, e); }
});

// Saved summary + how many messages came after it (the button offers "view" or "regenerate")
app.get('/api/conversations/:key/ai/summary', async (req, res) => {
    try {
        const st = await chatAi.summaryState(String(req.params.key));
        res.json({ success: true, summary: st.summary, at: st.at, newMessages: st.newMessages });
    } catch (e) { workspaceFail(res, e); }
});

// { force: true } = rewrite from the whole recent chat; otherwise update the saved summary with the
// new messages only (no AI call when nothing is new)
app.post('/api/conversations/:key/ai/summary', async (req, res) => {
    try {
        const key = String(req.params.key);
        const out = await chatAi.summarize({ chatKey: key, force: !!(req.body && req.body.force) });
        if (!out.cached) emitToChat(io, 'conversation_summary_updated', { chat_key: key, at: out.at, source: 'manual' });
        res.json({ success: true, ...out });
    } catch (e) { chatAiFail(res, e); }
});

app.post('/api/messages/:id/transcribe', async (req, res) => {
    try {
        const id = parseInt(req.params.id, 10);
        if (!Number.isInteger(id)) return res.status(400).json({ success: false, error: 'Invalid message' });
        const out = await chatAi.transcribe({ messageId: id, uploadsDir: UPLOADS_DIR });
        if (!out.cached) emitToChat(io, 'message_transcribed', { id: out.id, number: out.number, transcript: out.transcript });
        res.json({ success: true, transcript: out.transcript, cached: out.cached });
    } catch (e) { chatAiFail(res, e); }
});

app.post('/api/conversations/:key/ai/order-draft', async (req, res) => {
    try {
        const key = String(req.params.key);
        const kindRow = await require('./core/database/db-pg').query('SELECT kind FROM conversations WHERE chat_key = $1', [key]);
        const isGroup = (kindRow.rows[0] && kindRow.rows[0].kind !== 'direct') || require('./core/messaging/source-policy').looksLikeGroupKey(key);
        if (!/^\d{6,}$/.test(key) || isGroup) return res.status(400).json({ success: false, error: 'Orders can only be drafted from a customer chat (not a group).' });
        const extract = await chatAi.extractOrder({ chatKey: key });
        if (!extract.items.length) return res.status(422).json({ success: false, error: 'No order request found in this chat.' });
        const lastMsg = await require('./core/database/db-pg').query(
            'SELECT id FROM messages WHERE number = $1 ORDER BY timestamp DESC NULLS LAST, id DESC LIMIT 1', [key]
        );
        const draft = await createAiDraft({
            customerNumber: key,
            customerName: extract.name || undefined,
            address: extract.address || null,
            extract,
            // one draft per chat state: pressing the button again without new messages returns the same draft
            sourceMessageId: `chat:${key}:${lastMsg.rows[0] ? lastMsg.rows[0].id : 0}`,
        });
        if (!draft) return res.status(422).json({ success: false, error: 'No products from the catalog could be matched.' });
        if (!draft.replayed) io.emit('order_created', draft.order);
        res.json({ success: true, order: draft.order, unmatched: draft.unmatched, replayed: draft.replayed });
    } catch (e) { chatAiFail(res, e); }
});

// --- WhatsApp sources settings (groups / status / channels / broadcast) ---
app.get('/api/wa-sources', async (req, res) => {
    try {
        res.json({ success: true, policy: await waSources.loadPolicy(), sources: await waSources.listSources() });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/wa-sources/policy', async (req, res) => {
    try {
        const policy = await waSources.setPolicy(req.body || {});
        await waSources.pushPolicy({ emit: (ev, payload) => emitToService(io, ev, payload) });
        io.emit('wa_sources_changed');
        res.json({ success: true, policy });
    } catch (e) { res.status(e.status || 500).json({ success: false, error: e.message }); }
});

app.patch('/api/wa-sources/:jid', async (req, res) => {
    try {
        const { enabled, download_media } = req.body || {};
        const source = await waSources.setSource(req.params.jid, { enabled, downloadMedia: download_media }, req.user?.userId);
        await waSources.pushPolicy({ emit: (ev, payload) => emitToService(io, ev, payload) });
        io.emit('wa_sources_changed');
        res.json({ success: true, source });
    } catch (e) { res.status(e.status || 500).json({ success: false, error: e.message }); }
});

// Ask the worker for the current list of groups/channels (waits up to 10 s for the answer)
app.post('/api/wa-sources/refresh', async (req, res) => {
    try {
        if (waStatus.state !== 'ready') return res.status(503).json({ success: false, error: 'WhatsApp is not connected.' });
        await new Promise((resolve) => {
            const timer = setTimeout(resolve, 10000);
            sourceRefreshWaiters.add(() => { clearTimeout(timer); resolve(); });
            emitToService(io, 'service_list_sources', {});
        });
        res.json({ success: true, sources: await waSources.listSources() });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// --- REST Endpoint for WhatsApp Inbox Sync ---
app.get('/api/whatsapp/chats', async (req, res) => {
    try {
        if (waStatus.state !== 'ready') {
            return res.status(503).json({ success: false, error: 'WhatsApp service not ready', chats: [] });
        }
        requestInboxSync(false);
        res.json({ success: true, message: 'Inbox chat sync requested' });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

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

// Other names customers use for a product ("ইলিশ, ilish"): AI order drafts match them too
const saveProductAliases = async (productId, aliases) => {
    if (!(await require('./core/database/schema-cache').hasColumn('intelligent_product_catalog', 'aliases'))) return;
    const list = (Array.isArray(aliases) ? aliases : String(aliases || '').split(','))
        .map((a) => String(a || '').trim().slice(0, 80)).filter(Boolean).slice(0, 20);
    await require('./core/database/db-pg').query('UPDATE intelligent_product_catalog SET aliases = $2::text[] WHERE id = $1', [productId, [...new Set(list)]]);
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
        const bulkService = require('./knowledge-bulk-service');
        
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
        const bulkService = require('./knowledge-bulk-service');
        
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
        require('./crawler-service').runBackgroundCrawl(processId);

        res.json({ success: true, message: "Sync process started in the background.", id: processId });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/ai-brain/vectors/sync-products', async (req, res) => {
    try {
        const vs = require('./vector-service');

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
        const vs = require('./vector-service');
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
        const vs = require('./vector-service');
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

// --- Intelligence Evolution APIs ---
app.post('/api/ai-brain/simulate', async (req, res) => {
    try {
        const { text, number } = req.body;
        const profile = await db.getBusinessProfile();
        const history = await db.getConversationContext(number || 'tester', 5);
        
        // Detailed Trace
        const contextStr = await vectorService.getUnifiedContext(text, number);
        const aiResult = await aiService.generateAutoReply({
            context: contextStr,
            history: history,
            userMessage: text,
            businessName: profile.company_name
        });

        res.json({
            success: true,
            query: text,
            response: aiResult.reply,
            handover: aiResult.handover,
            action: aiResult.action,
            context: contextStr,
            history: history
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/intelligent-intents', async (req, res) => {
    try {
        const intents = await db.getIntents();
        res.json({ success: true, intents });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/intelligent-intents', async (req, res) => {
    try {
        const result = await db.addIntent(req.body);
        res.json({ success: true, id: result.id });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/intelligent-intents/:id', async (req, res) => {
    try {
        await db.deleteIntent(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// --- Database APIs (No changes needed) ---
app.get(['/api/customers', '/customers'], async (req, res) => { 
    try { 
        const customers = await db.getCustomers();
        // For performance, we'll only augment if specifically requested or keep it lightweight
        // But for OMS search, accuracy is key.
        const orders = await db.getOrders(); // Get all orders to calculate balances
        
        // B-1b: once the ledger is live it is the only source of what a customer owes
        const ledgerDue = await getLedgerDueMap();
        const augmented = customers.map(cust => {
            if (ledgerDue) return { ...cust, previous_due: ledgerDue.get(cust.number) || 0 };
            const customerOrders = (orders || []).filter(o => o.customer_number === cust.number && !['cancelled', 'delivered', 'merged'].includes(o.status));
            const latestOrder = customerOrders.length > 0 ? customerOrders[0] : null;
            
            let activeOrdersBalance = 0;
            if (latestOrder) {
                const total = parseFloat(latestOrder.total_amount?.toString().replace(/[^0-9.]/g, '')) || 0;
                const paid = parseFloat(latestOrder.amount_paid) || 0;
                activeOrdersBalance = Math.max(0, total - paid);
            }

            return {
                ...cust,
                previous_due: (parseFloat(cust.previous_due) || 0) + activeOrdersBalance
            };
        });

        res.json(augmented); 
    } catch (e) { 
        res.status(500).json({ error: e.message }); 
    } 
});
app.post(['/api/customers', '/customers'], async (req, res) => {
    try {
        const result = await db.addCustomer({
            name: req.body.name,
            number: req.body.number,
            email: req.body.email,
            address: req.body.address,
            city: req.body.city,
            companyName: req.body.companyName,
            lastPurchase: req.body.lastPurchase
        });
        res.json({ success: true, id: result.id });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});
app.get(['/api/messages', '/messages'], async (req, res) => {
    try {
        if (req.query.paginated === 'true') {
            const result = await db.getMessagesPaginated({
                page: parseInt(req.query.page) || 1,
                limit: parseInt(req.query.limit) || 50,
                status: req.query.status,
                dateFrom: req.query.dateFrom,
                dateTo: req.query.dateTo,
                search: req.query.search,
                campaignId: req.query.campaignId,
                templateId: req.query.templateId,
                mediaType: req.query.mediaType
            });
            res.json(result);
        } else {
            res.json(await db.getMessages());
        }
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/messages/bulk-delete', async (req, res, next) => {
    // { whatsappIds } = delete on WhatsApp (Smart Bulk Delete, handled below). This handler used to
    // answer 400 for that body, so the WhatsApp bulk delete never ran.
    if (Array.isArray(req.body && req.body.whatsappIds)) return next();
    const { messageIds } = req.body || {};
    if (!messageIds || !Array.isArray(messageIds)) return res.status(400).json({ error: 'Message IDs required' });
    try {
        // Dashboard log only (not WhatsApp); a copy of every removed row is kept for audit
        const removed = await chatActions.archiveDeleteByIds(messageIds, { userId: req.user?.userId });
        emitToChat(io, 'messages_deleted', { ids: removed.map((r) => r.message_id) });
        res.json({ success: true, deleted: removed.length });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Update Customer
app.put(['/api/customers', '/customers'], async (req, res) => {
    const { id, name, number, email, address, city, companyName, lastPurchase } = req.body;
    if (!id) return res.status(400).json({ error: 'ID is required' });
    try {
        await db.updateCustomer(id, { name, number, email, address, city, companyName, lastPurchase });
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Update Customer Tags
app.put('/api/contacts/:id/tags', async (req, res) => {
    try {
        await db.updateCustomerTags(req.params.id, req.body.tags);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Update Customer Score
app.put('/api/contacts/:id/score', async (req, res) => {
    try {
        await db.updateCustomerScore(req.params.id, req.body.score);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- De-duplication APIs ---
app.get('/api/contacts/duplicates', async (req, res) => {
    try {
        const duplicates = await db.getDuplicates();
        res.json(duplicates);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/contacts/merge', async (req, res) => {
    const { primaryId, duplicateIds } = req.body;
    if (!primaryId || !duplicateIds || !Array.isArray(duplicateIds)) {
        return res.status(400).json({ error: 'Primary ID and Duplicate IDs array are required' });
    }
    try {
        await db.mergeContacts(primaryId, duplicateIds);
        res.json({ success: true });
    } catch (err) {
        console.error('Merge Error:', err);
        res.status(500).json({ error: err.message });
    }
});

// --- Analytics APIs ---
app.get('/api/analytics/templates', async (req, res) => {
    try {
        const { id, startDate, endDate } = req.query;
        const stats = await db.getTemplateAnalytics(id, startDate, endDate);
        res.json(stats);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/analytics/templates/:id/details', async (req, res) => {
    try {
        const details = await db.getTemplateInteractionDetails(req.params.id);
        res.json(details);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/analytics/peak-hours', async (req, res) => {
    try {
        const { id, startDate, endDate } = req.query;
        const stats = await db.getPeakHourAnalytics(id, startDate, endDate);
        res.json(stats);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- AI Brain Order APIs ---
app.get('/api/ai-brain/orders', async (req, res) => {
    try {
        const orders = await db.getOrders(req.query.number);
        res.json(orders);
    } catch (e) { res.status(500).json({ error: e.message }); }
});

// Staff order from the AI Brain screen: same OrderService rules as OMS (B-3; was the legacy db.addOrder)
app.post('/api/ai-brain/orders', async (req, res) => {
    try {
        const o = req.body || {};
        let items = o.items;
        if (typeof items === 'string') { try { items = JSON.parse(items); } catch (e) { items = []; } }
        const result = await orderService.createOrder({
            source: 'oms',
            customer: { number: o.customer_number, name: o.shipping_details?.name, address: o.shipping_address || o.shipping_details?.address },
            items: Array.isArray(items) ? items : [],
            deliveryCharge: o.delivery_charge,
            discount: o.discount,
            notes: o.order_notes,
            idempotencyKey: o.idempotency_key || null,
            user: req.user,
        });
        if (o.shipping_details) {
            const { address, city, email, name } = o.shipping_details;
            await db.updateCustomerIntel(result.customerNumber, { address, city, email, name, lifecycle_stage: 'customer' });
        }
        await db.recalculateCustomerLTV(result.customerNumber);
        io.emit('customer_intel_updated', { number: result.customerNumber, action: 'order_sync' });
        res.json({ success: true, id: result.order.id, order: result.order, merged: result.merged });
    } catch (e) { sendOrderError(res, e, 'AI Brain order error'); }
});

// Legacy alias (used to overwrite amount_paid with no ledger row); same rules as the OMS route now.
app.patch('/api/ai-brain/orders/:id/payment', handleOrderPayment);

// ── Finance & Expense APIs ──────────────────────────────────────────
app.get('/api/ai-brain/expenses', async (req, res) => {
    try {
        const { from, to } = req.query;
        const expenses = await db.getExpenses(from, to);
        res.json({ success: true, expenses });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/ai-brain/expenses', async (req, res) => {
    try {
        const result = await db.addExpense(req.body);
        io.emit('expenses_updated');
        res.json({ success: true, id: result.id });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/ai-brain/expenses/:id', async (req, res) => {
    try {
        await db.deleteExpense(req.params.id);
        io.emit('expenses_updated');
        res.json({ success: true });
    } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get('/api/ai-brain/finance-overview', async (req, res) => {
    try {
        const { from, to } = req.query;
        const stats = await db.getFinanceOverview(from, to);
        res.json({ success: true, stats });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.get('/api/analytics/media-performance', async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const stats = await db.getMediaPerformanceAnalytics(startDate, endDate);
        res.json(stats);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/analytics/audience-performance', async (req, res) => {
    try {
        const { startDate, endDate } = req.query;
        const stats = await db.getAudiencePerformanceAnalytics(startDate, endDate);
        res.json(stats);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// Original template management APIs below...
app.get('/api/templates', async (req, res) => {
    try {
        res.json(await db.getTemplates());
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.get('/api/templates/:id', async (req, res) => {
    try {
        const template = await db.getTemplateById(req.params.id);
        if (!template) return res.status(404).json({ success: false, error: 'Template not found' });
        res.json({ success: true, template });
    } catch (e) {
        res.status(500).json({ success: false, error: e.message });
    }
});

app.post('/api/templates', async (req, res) => {
    const { title, content, category, media_path, media_type, attachments } = req.body;
    if (!title || !content) return res.status(400).json({ error: 'Title and Content are required' });
    try {
        const result = await db.addTemplate(title, content, category, media_path, media_type, attachments);
        // SIS: Protect assets
        if (media_path) await db.markAssetProtected(media_path, true);
        if (attachments && Array.isArray(attachments)) {
            for (const att of attachments) if (att.url) await db.markAssetProtected(att.url, true);
        }
        io.emit('templates_updated');
        res.json({ success: true, id: result.id });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.put('/api/templates/:id', async (req, res) => {
    const { title, content, category, media_path, media_type, attachments } = req.body;
    if (!title || !content) return res.status(400).json({ error: 'Title and Content are required' });
    try {
        await db.updateTemplate(req.params.id, title, content, category, media_path, media_type, attachments);
        // SIS: Protect new assets
        if (media_path) await db.markAssetProtected(media_path, true);
        if (attachments && Array.isArray(attachments)) {
            for (const att of attachments) if (att.url) await db.markAssetProtected(att.url, true);
        }
        io.emit('templates_updated');
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});


app.delete('/api/templates/:id', async (req, res) => {
    try {
        await db.deleteTemplate(req.params.id);
        io.emit('templates_updated');
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.post('/api/templates/:id/record-usage', async (req, res) => {
    try {
        await db.incrementTemplateUsage(req.params.id);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

app.put('/api/templates/:id/pin', async (req, res) => {
    try {
        const { is_pinned } = req.body;
        await db.toggleTemplatePin(req.params.id, is_pinned);
        res.json({ success: true });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

/* Bot Rules APIs removed */

// Unified Send API (Legacy or External Support)
app.post(['/api/send-message', '/send-message'], async (req, res) => {
    let { number, message } = req.body;
    const cleanNumber = phoneFormatter.formatNumber(number);
    if (!cleanNumber || !message) return res.status(400).json({ error: 'Number and message required' });

    // Check service state
    if (waStatus.state !== 'ready') return res.status(503).json({ error: 'WhatsApp service not ready' });

    // Emulate socket call to service
    emitToService(io, 'service_send_message', {
        chatId: `${cleanNumber}@c.us`, text: message, to: cleanNumber, sentVia: 'system'
    });
    res.json({ success: true, note: 'Message queued to service' });
});

// --- Group & Contact Management ---
app.get('/api/groups', async (req, res) => {
    try {
        const groups = await db.getGroups();
        // Add contact count for each group
        const groupsWithCount = await Promise.all(groups.map(async (g) => {
            const contacts = await db.getContactsByGroup(g.id);
            return { ...g, contactCount: contacts.length };
        }));
        res.json(groupsWithCount);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/groups', async (req, res) => {
    const { name, description } = req.body;
    try {
        const result = await db.addGroup(name, description);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/groups/:id', async (req, res) => {
    try {
        await db.deleteGroup(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/groups/:id/contacts', async (req, res) => {
    try {
        const contacts = await db.getContactsByGroup(req.params.id);
        res.json(contacts);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/groups/:id/contacts/sync', async (req, res) => {
    const { contactIds } = req.body;
    try {
        await db.syncGroupContacts(req.params.id, contactIds);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/groups/:id/contacts/bulk-add', async (req, res) => {
    const { contactIds } = req.body;
    try {
        for (const contactId of contactIds) {
            await db.addContactToGroup(contactId, req.params.id);
        }
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

// Remove a contact from a specific group
// Query param: ?mode=group_only  → remove from group only (contact stays in system)
// Query param: ?mode=full_delete → permanently delete the contact from the entire system
app.delete('/api/groups/:groupId/contacts/:contactId', async (req, res) => {
    const { groupId, contactId } = req.params;
    const mode = req.query.mode || 'group_only';
    if (!['group_only', 'full_delete'].includes(mode)) {
        return res.status(400).json({ error: 'mode must be group_only or full_delete' });
    }
    try {
        if (mode === 'full_delete') {
            await db.deleteCustomer(contactId);
        } else {
            await db.removeContactFromGroup(contactId, groupId);
        }
        res.json({ success: true, mode });
    } catch (err) {
        console.error('[Hub] Remove contact from group error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/contacts/bulk', async (req, res) => {
    const { contacts, groupId } = req.body;
    try {
        const results = await db.bulkAddContactsWithGroup(contacts, groupId);
        res.json({ success: true, count: results.length });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/contacts/stats', async (req, res) => {
    try {
        const stats = await db.getContactStats();
        res.json(stats);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/contacts/profile/:number', async (req, res) => {
    try {
        const number = req.params.number;
        const contact = await db.getCustomerByNumber(number);
        if (!contact) return res.status(404).json({ error: 'Contact not found' });
        
        const contactHistory = await db.getContactHistory(contact.id);
        const orders = await db.getOrders(number);
        const financialDNA = await getFinancialDNA(number);
        const financialLedger = await getFinancialTimeline(number);
        
        // Dynamic Balance Calculation: Take only the LATEST active order's balance to avoid double-counting
        const activeOrders = (orders || []).filter(o => !['cancelled', 'delivered', 'merged'].includes(o.status));
        const latestOrder = activeOrders.length > 0 ? activeOrders[0] : null;
        
        let activeOrdersBalance = 0;
        if (latestOrder) {
            const total = parseFloat(latestOrder.total_amount?.toString().replace(/[^0-9.]/g, '')) || 0;
            const paid = parseFloat(latestOrder.amount_paid) || 0;
            activeOrdersBalance = Math.max(0, total - paid);
        }

        // Augment contact with real-time active balance (B-1b: the ledger, once live)
        const ledgerDue = await getLedgerDueMap([contact.number]);
        contact.previous_due = ledgerDue
            ? (ledgerDue.get(contact.number) || 0)
            : (parseFloat(contact.previous_due) || 0) + activeOrdersBalance;
        
        if (contact) {
            contact.phone = contact.number; // Compatibility for frontend
        }
        
        res.json({
            success: true,
            contact,
            history: contactHistory.history, // Extract only the history array
            orders,
            financialDNA,
            financialLedger
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/contacts/financial-dna/:number', async (req, res) => {
    try {
        const dna = await getFinancialDNA(req.params.number);
        res.json({ success: true, dna });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/contacts/financial-ledger/:number', async (req, res) => {
    try {
        const ledger = await getFinancialTimeline(req.params.number);
        res.json({ success: true, ledger });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/contacts/:number/addresses', async (req, res) => {
    try {
        const { action, addressData } = req.body;
        const result = await db.manageSavedAddress(req.params.number, action, addressData);
        res.json(result);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.put('/api/contacts/:id/tags', async (req, res) => {
    try {
        const { tags } = req.body;
        await db.updateCustomerTags(req.params.id, tags);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/contacts/:id/history', async (req, res) => {
    try {
        const history = await db.getContactHistory(req.params.id);
        res.json(history);
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/contacts/history-by-phone/:phone', async (req, res) => {
    try {
        const history = await db.getContactHistoryByPhone(req.params.phone);
        res.json(history);
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// --- AI Template & Content Refinement ---
app.post('/api/ai/generate', async (req, res) => {
    const { prompt, category, useSpintax } = req.body;
    if (!prompt) return res.status(400).json({ error: 'Prompt is required' });

    try {
        const content = await aiService.generateTemplate(prompt, category, useSpintax);
        res.json({ success: true, content });
    } catch (err) {
        console.error('[Hub] AI error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/ai-brain/knowledge/tune', async (req, res) => {
    const { text } = req.body;
    if (!text) return res.status(400).json({ error: 'Text is required' });

    try {
        const refined = await aiService.tuneKnowledge(text);
        res.json({ success: true, refined });
    } catch (err) {
        console.error('[Hub] AI Knowledge Tune error:', err);
        res.status(500).json({ error: err.message });
    }
});

app.post('/api/contacts/bulk-delete', async (req, res) => {
    const { contactIds } = req.body;
    if (!contactIds || !Array.isArray(contactIds)) return res.status(400).json({ error: 'Contact IDs required' });

    const processId = `delete_contacts_${Date.now()}`;
    cancelledProcesses.delete(processId);
    res.json({ success: true, message: 'Bulk delete started', id: processId });

    // Start process modal
    io.emit('process_start', { id: processId, title: 'Deleting Contacts', total: contactIds.length });

    const BATCH_SIZE = 250; // SQLite Transaction Batch
    const UPDATE_INTERVAL = 10; // Progress UI Interval
    let totalDeleted = 0;

    const processBulk = async () => {
        for (let i = 0; i < contactIds.length; i += BATCH_SIZE) {
            if (cancelledProcesses.has(processId)) {
                cancelledProcesses.delete(processId);
                io.emit('process_end', { status: 'failed', message: 'Deletion cancelled by user.' });
                return;
            }
            const batch = contactIds.slice(i, i + BATCH_SIZE);
            try {
                // Perform deletion in transactional batches for speed
                const result = await db.bulkDeleteCustomers(batch);

                // Detailed progress updates for UI (Hybrid feel)
                for (let j = 0; j < batch.length; j++) {
                    totalDeleted++;
                    if (totalDeleted % UPDATE_INTERVAL === 0 || totalDeleted === contactIds.length) {
                        io.emit('process_update', {
                            message: `Deleting: ${totalDeleted}/${contactIds.length} 🗑️`,
                            type: 'success',
                            current: totalDeleted
                        });
                    }
                }
            } catch (err) {
                console.error(`[Hub] Batch delete error at index ${i}:`, err);
                io.emit('process_update', {
                    message: `Error in batch deletion: ${err.message}`,
                    type: 'error',
                    current: totalDeleted
                });
            }
        }

        io.emit('process_end', {
            status: 'completed',
            message: `Successfully deleted ${totalDeleted} contacts using Hybrid-Dynamic engine.`
        });

        // Notify frontend to refresh
        io.emit('sync_status', { type: 'contacts', success: true, count: totalDeleted });
    };

    processBulk();
});

app.delete('/api/contacts/:id', async (req, res) => {
    try {
        await db.deleteCustomer(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.delete('/api/messages/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const message = await db.getMessageById(id);
        if (!message) return res.status(404).json({ success: false, error: 'Message not found' });

        // A send that failed never reached WhatsApp: remove it here only
        if (!message.whatsapp_id && message.status === 'failed') {
            await chatActions.archiveDeleteById(message.id, { userId: req.user?.userId });
            emitToChat(io, 'message_deleted', { id: message.id, whatsappId: null });
            return res.json({ success: true, message: 'Failed message removed' });
        }
        if (!message.whatsapp_id || !/^(true|false)_/.test(message.whatsapp_id)) {
            return res.status(400).json({ success: false, error: 'This message has no complete WhatsApp id, so it cannot be deleted on WhatsApp.' });
        }
        if (waStatus.state !== 'ready') return res.status(503).json({ success: false, error: 'WhatsApp is not connected.' });

        const result = await requestWhatsAppDelete(message.whatsapp_id);
        if (!result.success) {
            return res.status(422).json({ success: false, error: result.error || 'WhatsApp did not delete the message.' });
        }
        await chatActions.archiveDeleteById(message.id, { userId: req.user?.userId });
        emitToChat(io, 'message_deleted', { id: message.id, whatsappId: message.whatsapp_id });
        res.json({ success: true, message: 'Message deleted for everyone' });
    } catch (err) {
        console.error('[Hub] Message delete error:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ─── Smart Bulk Delete APIs ───────────────────────────────────────────────────

/**
 * POST /api/messages/delete-candidates/preview
 * Returns the list of messages that would be deleted based on filters.
 * Body: { templateIds: number[], statusFilter: string, numbers?: string[] }
 */
app.post('/api/messages/delete-candidates/preview', async (req, res) => {
    const { templateIds, statusFilter = 'all', numbers = [] } = req.body;
    if (!templateIds || !Array.isArray(templateIds) || templateIds.length === 0) {
        return res.status(400).json({ error: 'templateIds array is required' });
    }
    try {
        const candidates = await db.getDeleteCandidates(templateIds, statusFilter, numbers);
        res.json({ success: true, count: candidates.length, candidates });
    } catch (err) {
        console.error('[Hub] Smart Delete Preview error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/messages/bulk-delete
 * Bulk delete messages from WhatsApp by their whatsapp_ids.
 * Body: { whatsappIds: string[] }
 * Uses ProcessModal on frontend via socket events.
 */
app.post('/api/messages/bulk-delete', async (req, res) => {
    const { whatsappIds } = req.body;
    if (!whatsappIds || !Array.isArray(whatsappIds) || whatsappIds.length === 0) {
        return res.status(400).json({ error: 'whatsappIds array is required' });
    }

    const processId = `bulk_delete_msgs_${Date.now()}`;
    cancelledProcesses.delete(processId);

    // Respond immediately so frontend can show the process modal
    res.json({ success: true, message: 'Bulk delete started', total: whatsappIds.length, id: processId });

    io.emit('process_start', { id: processId, title: 'Smart Bulk Delete', total: whatsappIds.length });

    const DELAY_MS = 1500; // 1.5s per message — prevents WhatsApp ban
    let deletedCount = 0;
    let failedCount = 0;

    const processBulkDelete = async () => {
        for (let i = 0; i < whatsappIds.length; i++) {
            if (cancelledProcesses.has(processId)) {
                cancelledProcesses.delete(processId);
                io.emit('process_end', { status: 'failed', message: 'Bulk deletion cancelled by user.' });
                return;
            }
            const whatsappId = whatsappIds[i];

            try {
                const result = await requestWhatsAppDelete(whatsappId, 10000);

                if (result.success) {
                    const archived = await chatActions.archiveDeleteByWhatsappId(whatsappId, { reason: 'bulk_delete', userId: req.user?.userId });
                    deletedCount++;
                    io.emit('process_update', {
                        message: `Deleted ${deletedCount}/${whatsappIds.length} messages 🗑️`,
                        type: 'success',
                        current: i + 1
                    });
                    // Notify all clients to remove the message from UI
                    emitToChat(io, 'message_deleted', { id: archived ? archived.message_id : null, whatsappId });
                } else {
                    failedCount++;
                    io.emit('process_update', {
                        message: `Failed: ${whatsappId.slice(-6)} — ${result.error || 'Unknown error'}`,
                        type: 'error',
                        current: i + 1
                    });
                }
            } catch (err) {
                failedCount++;
                console.error(`[Hub] Bulk delete error for ${whatsappId}:`, err.message);
                io.emit('process_update', {
                    message: `Error on message ${i + 1}: ${err.message}`,
                    type: 'error',
                    current: i + 1
                });
            }

            // Rate-limit delay between messages to prevent WhatsApp ban
            if (i < whatsappIds.length - 1) {
                await new Promise(resolve => setTimeout(resolve, DELAY_MS));
            }
        }

        const statusMsg = failedCount === 0
            ? `✅ Successfully deleted ${deletedCount} messages.`
            : `Deleted ${deletedCount}, Failed ${failedCount} messages.`;

        io.emit('process_end', {
            status: failedCount === 0 ? 'completed' : 'failed',
            message: statusMsg
        });
    };

    processBulkDelete();
});

/**
 * POST /api/messages/template-send-groups
 * Returns recipients grouped by template + send_date.
 * Used to power the "Campaign Date Chooser" popup + recipient checkboxes.
 * Body: { templateIds: number[] }
 */
app.post('/api/messages/template-send-groups', async (req, res) => {
    const { templateIds } = req.body;
    if (!templateIds || !Array.isArray(templateIds) || templateIds.length === 0) {
        return res.status(400).json({ error: 'templateIds array is required' });
    }
    try {
        const groups = await db.getTemplateSendGroups(templateIds);
        res.json({ success: true, groups });
    } catch (err) {
        console.error('[Hub] template-send-groups error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

// ─── Scheduled Campaigns APIs ───────────────────────────────────────────────────────────────

/**
 * POST /api/campaigns/schedule
 * Create a new scheduled campaign.
 * Body: { name, message, target_type, target_id, target_name, scheduled_at, total_recipients }
 */
app.post('/api/campaigns/schedule', async (req, res) => {
    const { name, message, target_type, target_id, target_name, scheduled_at, total_recipients, template_id } = req.body;

    if (!name || !message || !target_type || !target_id || !scheduled_at) {
        return res.status(400).json({
            error: 'name, message, target_type, target_id, and scheduled_at are required'
        });
    }
    if (!['contact', 'group'].includes(target_type)) {
        return res.status(400).json({ error: 'target_type must be "contact" or "group"' });
    }

    // Ensure scheduled_at is in the future
    const scheduledDate = new Date(scheduled_at);
    if (isNaN(scheduledDate.getTime()) || scheduledDate <= new Date()) {
        return res.status(400).json({ error: 'scheduled_at must be a valid future datetime' });
    }

    try {
        const result = await db.createScheduledCampaign({
            name,
            message,
            target_type,
            target_id,
            target_name: target_name || null,
            scheduled_at: scheduledDate.toISOString(),
            total_recipients: total_recipients || 0,
            template_id: template_id || null,
            delayMin: req.body.delayMin,
            delayMax: req.body.delayMax,
            execution_windows: req.body.executionWindows,
            respect_execution_windows: req.body.respectExecutionWindows !== undefined ? (req.body.respectExecutionWindows ? 1 : 0) : 1
        });
        io.emit('scheduled_campaigns_changed');
        res.json({ success: true, id: result.id });
    } catch (err) {
        console.error('[Hub] Schedule campaign error:', err.message);
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/campaigns/scheduled
 * Returns all pending/running scheduled campaigns.
 */
app.get('/api/campaigns/scheduled', async (req, res) => {
    try {
        const showAll = req.query.all === 'true';
        const campaigns = await db.getScheduledCampaigns(showAll);
        res.json({ success: true, campaigns });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/campaigns/scheduled/:id/details
 * Returns individual message logs for a specific campaign.
 */
app.get('/api/campaigns/scheduled/:id/details', async (req, res) => {
    try {
        const messages = await db.getCampaignMessages(req.params.id);
        res.json({ success: true, messages });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.get('/api/campaigns/active-execution', (req, res) => {
    const state = getActiveExecutionState();
    res.json({ success: true, execution: state });
});

/**
 * PATCH /api/campaigns/scheduled/:id/cancel
 * Cancel a pending scheduled campaign.
 */
app.patch('/api/campaigns/scheduled/:id/cancel', async (req, res) => {
    try {
        const result = await db.cancelScheduledCampaign(req.params.id);
        if (result.success) {
            io.emit('scheduled_campaigns_changed');
            res.json({ success: true });
        } else {
            res.status(409).json({ error: 'Campaign cannot be cancelled (not in pending state)' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * PATCH /api/campaigns/scheduled/:id/pause
 */
app.patch('/api/campaigns/scheduled/:id/pause', async (req, res) => {
    try {
        const id = String(req.params.id);
        const result = await db.toggleScheduledCampaignPause(id, true);
        if (result.success) {
            pausedProcesses.set(id, true); // Notify CampaignService engine
            setCampaignPaused(id, true);  // Notify Scheduler engine
            io.emit('scheduled_campaigns_changed');
            io.emit('execution_state_changed', { campaignId: id, state: 'paused' });
            res.json({ success: true });
        } else {
            res.status(409).json({ error: 'Campaign cannot be paused' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * PATCH /api/campaigns/scheduled/:id
 * Update a pending scheduled campaign (e.g. message or next scheduled time).
 */
app.patch('/api/campaigns/scheduled/:id', async (req, res) => {
    try {
        const { message, scheduled_at } = req.body;
        const result = await db.updateScheduledCampaign(req.params.id, { message, scheduled_at });

        if (result.success) {
            io.emit('scheduled_campaigns_changed');
            res.json({ success: true });
        } else {
            res.status(409).json({ error: result.error || 'Update failed' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

app.patch('/api/campaigns/scheduled/:id/resume', async (req, res) => {
    try {
        const id = String(req.params.id);
        const additionalMinutes = parseInt(req.body.additional_minutes) || 0;

        // Prevents redundant resumes if already in the middle of a resume/running
        const currentCampaign = await db.getScheduledCampaignById(id);
        if (currentCampaign && currentCampaign.status !== 'paused') {
            return res.json({ success: true, message: 'Campaign is not paused' });
        }

        const result = await db.resumeScheduledCampaign(id, additionalMinutes);
        if (result.success) {
            pausedProcesses.delete(id); // Notify CampaignService engine
            setCampaignPaused(id, false); // Notify Scheduler engine
            io.emit('scheduled_campaigns_changed');
            io.emit('execution_state_changed', { campaignId: id, state: 'running' });
            res.json({ success: true, newScheduledAt: result.newScheduledAt });
        } else {
            res.status(409).json({ error: result.error || 'Campaign cannot be resumed' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * DELETE /api/campaigns/scheduled/:id
 * Hard delete a cancelled/completed/failed campaign from the queue.
 */
app.delete('/api/campaigns/scheduled/:id', async (req, res) => {
    try {
        const result = await db.deleteScheduledCampaign(req.params.id);
        if (result.success) {
            io.emit('scheduled_campaigns_changed');
            res.json({ success: true });
        } else {
            res.status(409).json({ error: 'Campaign cannot be deleted (must be cancelled/completed/failed first)' });
        }
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/settings/scheduler
 * Returns current scheduler delay settings.
 */
app.get('/api/settings/scheduler', async (req, res) => {
    try {
        const settings = await db.getAllSettings();
        res.json({
            success: true,
            delayMinMs: parseInt(settings.scheduler_delay_min_ms || '8000', 10),
            delayMaxMs: parseInt(settings.scheduler_delay_max_ms || '15000', 10),
        });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * PATCH /api/settings/scheduler
 * Updates scheduler delay settings.
 */
app.patch('/api/settings/scheduler', async (req, res) => {
    try {
        const { delayMinMs, delayMaxMs } = req.body;
        await db.setSetting('scheduler_delay_min_ms', delayMinMs);
        await db.setSetting('scheduler_delay_max_ms', delayMaxMs);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * GET /api/settings
 * Fetch all application settings
 */
// --- AI & Handover Control Endpoints ---
app.post('/api/customers/toggle-ai', async (req, res) => {
    const { number, ai_paused, handover_requested } = req.body;
    try {
        await db.updateCustomerAIStatusByNumber(number, { ai_paused, handover_requested });
        res.json({ success: true });
    } catch (err) {
        console.error('Error toggling customer AI:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/customers/ai-status/:number', async (req, res) => {
    try {
        const status = await db.getCustomerAIStatus(req.params.number);
        res.json({ success: true, status });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/analytics', async (req, res) => {
    try {
        const stats = await db.getAIAnalytics();
        res.json({ success: true, stats });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/intelligence-stats', async (req, res) => {
    try {
        const stats = await db.getIntelligenceStats();
        // Include very recent AI logs for the heartbeat feed
        const recentLogs = await db.getAILogs(5, 0);
        res.json({ success: true, stats, heartbeat: recentLogs.logs });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/executive-brief', async (req, res) => {
    try {
        const stats = await db.getIntelligenceStats();
        const brief = await aiService.generateIntelligenceBrief(stats);
        res.json({ success: true, brief });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/logs', async (req, res) => {
    const limit = parseInt(req.query.limit) || 50;
    const offset = parseInt(req.query.offset) || 0;
    try {
        const result = await db.getAILogs(limit, offset);
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/intent-analytics', async (req, res) => {
    try {
        const analytics = await db.getAIIntentAnalytics();
        res.json({ success: true, analytics });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// --- AI API Configuration Endpoints ---
app.get('/api/ai-brain/configs', async (req, res) => {
    try {
        const configs = await db.getAIConfigs();
        res.json({ success: true, configs });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/ai-brain/configs', async (req, res) => {
    try {
        const result = await db.addAIConfig(req.body);
        res.json({ success: true, id: result.id });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.put('/api/ai-brain/configs/:id', async (req, res) => {
    try {
        await db.updateAIConfig(req.params.id, req.body);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/ai-brain/configs/:id', async (req, res) => {
    try {
        await db.deleteAIConfig(req.params.id);
        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/configs/:id/logs', async (req, res) => {
    try {
        const limit = parseInt(req.query.limit) || 50;
        const offset = parseInt(req.query.offset) || 0;
        const result = await db.getAIConfigLogs(req.params.id, limit, offset);
        res.json({ success: true, ...result });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.get('/api/ai-brain/usage-stats', async (req, res) => {
    try {
        const days = parseInt(req.query.days) || 7;
        const stats = await db.getAIUsageStats(days);
        const configStats = await db.getAIConfigStats();
        res.json({ success: true, stats, configStats });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/ai-brain/simulate', async (req, res) => {
    try {
        const { text, number } = req.body;
        if (!text || !number) return res.status(400).json({ success: false, error: 'Text and number are required' });

        const profile = await db.getBusinessProfile();
        const enhancedContext = await db.getEnhancedConversationContext(number, 10);
        const contextStr = await vectorService.getUnifiedContext(text, number);

        const aiResult = await aiService.generateAutoReply({
            context: contextStr,
            history: enhancedContext.fullContext,
            userMessage: text,
            businessName: profile.company_name,
            customerNumber: number
        });

        res.json({
            success: true,
            response: aiResult.reply,
            context: contextStr,
            action: aiResult.action || null,
            handover: aiResult.handover,
            intel: aiResult.intel
        });
    } catch (error) {
        console.error("AI Simulation Error:", error);
        res.status(500).json({ success: false, error: error.message });
    }
});

app.post('/api/ai-brain/tune-profile', async (req, res) => {
    try {
        const { text } = req.body;
        if (!text) return res.status(400).json({ success: false, error: 'Text is required' });
        const tunedText = await aiService.tuneProfileOverview(text);
        res.json({ success: true, tunedText });
    } catch (error) {
        res.status(500).json({ success: false, error: error.message });
    }
});

// Settings & Config
app.get('/api/settings', async (req, res) => {
    try {
        const settings = await db.getAllSettings();
        res.json({ success: true, settings });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

/**
 * POST /api/settings
 * Update multiple application settings
 */
app.post('/api/settings', async (req, res) => {
    try {
        const { settings } = req.body;
        if (!settings || typeof settings !== 'object') {
            return res.status(400).json({ error: 'settings object required' });
        }

        for (const [key, value] of Object.entries(settings)) {
            await db.setSetting(key, typeof value === 'string' ? value : JSON.stringify(value));
        }

        res.json({ success: true });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});


/**
 * GET /api/campaigns/active
 * Get active persistent executions for Floating Controller
 */
app.get('/api/campaigns/active', async (req, res) => {
    try {
        const actives = await db.getActiveExecutions();
        res.json({ success: true, executions: actives });
    } catch (err) {
        res.status(500).json({ error: err.message });
    }
});

const PORT = process.env.PORT || 3001;

/**
 * PRODUCTION-GRADE: Ensures the target port is available by killing 
 * any ghost/orphan processes holding it (Windows Specific).
 */
const ensurePortAvailable = async (port) => {
    if (process.platform !== 'win32') return;

    try {
        const currentPid = process.pid;
        const parentPid = process.ppid;
        const findCmd = `netstat -ano | findstr :${port} | findstr LISTENING`;
        const output = execSync(findCmd, { encoding: 'utf8' }).trim();
        
        if (output) {
            const lines = output.split('\n');
            const pids = new Set();
            lines.forEach(line => {
                const parts = line.trim().split(/\s+/);
                const pid = parts[parts.length - 1];
                if (pid && pid !== '0' && pid !== String(currentPid) && pid !== String(parentPid)) {
                    pids.add(pid);
                }
            });

            for (const pid of pids) {
                console.log(`[Server] ⚠️ Port ${port} is held by PID ${pid}. Attempting cleanup...`);
                try {
                    execSync(`taskkill /F /PID ${pid}`, { stdio: 'ignore' });
                } catch (e) {}
            }
            
            if (pids.size > 0) {
                await new Promise(r => setTimeout(r, 1000));
            }
        }
    } catch (e) {}
};

// --- HUMAN-IN-THE-LOOP (HITL) AI CACHE CONTROL APIs ---
app.get('/api/ai/cache-clusters', async (req, res) => {
    try {
        const clusters = await db.getCacheClusters('default');
        res.json({ success: true, clusters });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.get('/api/ai/cache-analytics', async (req, res) => {
    try {
        const analytics = await db.getCacheAnalytics('default');
        res.json({ success: true, ...analytics });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/ai/cache-clusters/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { responseText, isGolden, intentKey } = req.body;
        const result = await db.updateCacheResponse(id, responseText, isGolden, intentKey);
        res.json({ success: true, ...result });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/ai/cache-clusters/reassign', async (req, res) => {
    try {
        const { id, targetIntent } = req.body;
        const result = await db.reassignCacheIntent(id, targetIntent);
        res.json({ success: true, ...result });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.delete('/api/ai/cache-clusters/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await db.deleteCacheItem(id);
        res.json({ success: true, ...result });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.post('/api/ai/cache-clusters/add-query', async (req, res) => {
    try {
        const { intentKey, pureQuery, responseText, isGolden } = req.body;
        if (!intentKey || !pureQuery) {
            return res.status(400).json({ success: false, error: 'intentKey and pureQuery are required' });
        }
        await vectorService.setSemanticCachedResponse(
            pureQuery,
            intentKey,
            typeof responseText === 'string' ? JSON.parse(responseText) : (responseText || { reply: 'Default approved answer.' }),
            'default'
        );
        if (isGolden) {
            const cleanQuery = pureQuery.toLowerCase().replace(/[^\w\s\u0980-\u09FF]/gi, '').trim();
            const queryHash = crypto.createHash('md5').update(`default_${cleanQuery}`).digest('hex');
            const item = await db.getCachedAIResponse(queryHash);
            if (item) {
                await db.updateCacheResponse(item.id, item.response_text, 1, intentKey);
            }
        }
        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// ── Next-Gen Enterprise Cache Control Studio APIs ──────────────────────────

// 1. Live Cache Simulator
app.post('/api/ai/cache-clusters/test-query', async (req, res) => {
    try {
        const { queryText } = req.body;
        if (!queryText) return res.status(400).json({ success: false, error: 'queryText is required' });

        const DYNAMIC_MATH_PATTERN = /(\d+(\.\d+)?\s*(kg|কেজি|gm|g|গ্রাম|পিস|টি|প্যাক|কেজির|টাকা|হিসাব|দাম কত|মোট কত|কত আসবে|কত টাকা|কত দাম|হিসেব|কয় টাকা|কোয়ান্টিটি|পরিমাণ)|হিসাব|ক্যালকুলেট|হিসেব|মোট কত|দাম কত আসবে|ক্যালকুলেশন)/i;
        const hasNumbersWithUnits = /\d+/.test(queryText) && /(কেজি|kg|gm|গ্রাম|টাকা|দাম|পিস|টি|কত)/i.test(queryText);
        
        if (DYNAMIC_MATH_PATTERN.test(queryText) || hasNumbersWithUnits) {
            return res.json({
                success: true,
                isMathQuery: true,
                hit: false,
                status: 'BYPASS_LIVE_MATH',
                message: '🛑 Dynamic calculation detected! All math/unit queries BYPASS CACHE for 100% accurate AI calculation.'
            });
        }

        const emb = await vectorService.generateEmbedding(queryText);
        const thresholdStr = await db.getSetting('cache_similarity_threshold');
        const threshold = thresholdStr ? parseFloat(thresholdStr) : 0.95;
        const hit = await vectorService.getSemanticCachedResponse(queryText, null, 'default', emb);

        if (hit) {
            return res.json({
                success: true,
                isMathQuery: false,
                hit: true,
                status: 'CACHE_HIT',
                thresholdUsed: threshold,
                response: hit
            });
        }

        res.json({
            success: true,
            isMathQuery: false,
            hit: false,
            status: 'CACHE_MISS',
            thresholdUsed: threshold,
            message: 'No 95%+ vector match found in cache. Will execute Live AI RAG.'
        });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// 2. AI Auto-Synonym Generator
app.post('/api/ai/cache-clusters/generate-synonyms', async (req, res) => {
    try {
        const { intentKey, sampleQuery } = req.body;
        const prompt = `Generate 5 natural Bengali customer question phrasings for customer support intent "${intentKey}" based on sample query "${sampleQuery || ''}". Output pure JSON array of strings ONLY: ["q1", "q2", "q3", "q4", "q5"]`;
        const aiService = require('./ai-service');
        const result = await aiService.executeAITask('GENERAL', prompt, 'Respond only with a JSON array.');
        let questions = [];
        try {
            const jsonStr = result.replace(/```json|```/g, '').trim();
            questions = JSON.parse(jsonStr);
        } catch (e) {
            questions = [
                `${sampleQuery || intentKey} সম্পর্কিত তথ্য দিন`,
                `এটার নিয়ম কি?`,
                `ডিটেইলস জানাবেন?`
            ];
        }
        res.json({ success: true, questions });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// 3. Bulk Golden Lock
app.post('/api/ai/cache-clusters/bulk-golden', async (req, res) => {
    try {
        const { intentKey, isGolden } = req.body;
        if (!intentKey) return res.status(400).json({ success: false, error: 'intentKey required' });
        await db.runQuery('UPDATE ai_response_cache SET is_golden = ? WHERE intent_key = ?', [isGolden ? 1 : 0, intentKey]);
        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// 4. Sensitivity Settings
app.get('/api/ai/cache-settings', async (req, res) => {
    try {
        const threshold = await db.getSetting('cache_similarity_threshold') || '0.95';
        const ttl = await db.getSetting('cache_ttl_mode') || 'PERMANENT';
        res.json({ success: true, threshold: parseFloat(threshold), ttl });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

app.put('/api/ai/cache-settings', async (req, res) => {
    try {
        const { threshold, ttl } = req.body;
        if (threshold !== undefined) await db.saveSettings({ cache_similarity_threshold: String(threshold) });
        if (ttl !== undefined) await db.saveSettings({ cache_ttl_mode: String(ttl) });
        res.json({ success: true });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// 5. Uncached Real Customer Query Feed ("AI Miss-to-Cache Stream")
app.get('/api/ai/cache-uncached-queries', async (req, res) => {
    try {
        const logs = await db.allQuery(
            `SELECT id, customer_number, query, context, response_text, created_at 
             FROM ai_logs 
             WHERE context NOT LIKE '%[SEMANTIC CACHE HIT]%' 
             ORDER BY id DESC LIMIT 20`
        );
        res.json({ success: true, uncached: logs || [] });
    } catch (e) { res.status(500).json({ success: false, error: e.message }); }
});

// Final error middleware (after all routes): thrown/next(err) errors -> generic 500 + request id
app.use(errorHandler);

if (process.env.NODE_ENV !== 'test') {
    let retryAttempts = 0;
    const maxRetryAttempts = 10;

    // 🛡️ Graceful Nodemon Restart & Signal Handlers (Frees port 3001 instantly)
    process.once('SIGUSR2', () => {
        console.log('[Server] 🔄 Nodemon restart signal received. Releasing port 3001...');
        try { server.close(); } catch (e) {}
        process.kill(process.pid, 'SIGUSR2');
    });

    process.on('SIGINT', () => {
        console.log('[Server] 🛑 Shutdown signal received. Releasing port 3001...');
        try { server.close(); } catch (e) {}
        process.exit(0);
    });

    const startServer = async () => {
        try {
            await ensurePortAvailable(PORT);
            
            const listenWithRetry = () => {
                server.listen(PORT, async () => {
                    console.log(`API Server running on port ${PORT}`);
                    retryAttempts = 0; // Reset counter on clean bind
                    initScheduler(io, db);
                    require('./crawler-service').start();

                    // Recover stuck campaigns
                    try {
                        await campaignService.recoverCampaigns();
                    } catch (e) {
                        console.error('Failed to recover campaigns:', e);
                    }

                    // --- Daily SIS Cleanup Service (Runs at 3 AM) ---
                    const cron = require('node-cron');
                    cron.schedule('0 3 * * *', async () => {
                        console.log('[SIS] Starting daily media cleanup...');
                        try {
                            const dbRef = require('./db');
                            const assets = await dbRef.dbAll(`SELECT * FROM media_assets WHERE is_protected = 0`);
                            const now = Date.now();
                            const maxAge = 30 * 24 * 60 * 60 * 1000;

                            for (const asset of assets) {
                                // Only ever delete inside uploads/ (the URL comes from the DB)
                                const filePath = resolveUploadPath(asset.url);
                                if (filePath && fs.existsSync(filePath)) {
                                    const stats = fs.statSync(filePath);
                                    if (now - stats.mtimeMs > maxAge) {
                                        console.log(`[SIS] Deleting old unprotected asset: ${asset.url}`);
                                        fs.unlinkSync(filePath);
                                        await dbRef.dbRun(`DELETE FROM media_assets WHERE hash = ?`, [asset.hash]);
                                    }
                                } else {
                                    await dbRef.dbRun(`DELETE FROM media_assets WHERE hash = ?`, [asset.hash]);
                                }
                            }
                        } catch (err) {
                            console.error('[SIS] Cleanup Error:', err);
                        }
                    });
                });
            };

            server.on('error', async (err) => {
                if (err.code === 'EADDRINUSE') {
                    retryAttempts++;
                    console.warn(`[Server] ⚠️ Port ${PORT} in use (Attempt ${retryAttempts}/${maxRetryAttempts}). Retrying in 1.5s after OS release...`);
                    await ensurePortAvailable(PORT);
                    if (retryAttempts < maxRetryAttempts) {
                        setTimeout(() => {
                            try {
                                server.close(() => {
                                    listenWithRetry();
                                });
                            } catch (e) {
                                try { listenWithRetry(); } catch (err2) {}
                            }
                        }, 1500);
                    } else {
                        console.error(`[Server] 🚨 Critical: Could not bind port ${PORT} after ${maxRetryAttempts} retries.`);
                    }
                }
            });

            listenWithRetry();
        } catch (err) {
            console.error('[Server] Failed to start:', err);
        }
    };

    startServer();
}

module.exports = app;
// For integration tests (test mode never calls listen()): the HTTP server and Socket.io instance.
module.exports.httpServer = server;
module.exports.io = io;
