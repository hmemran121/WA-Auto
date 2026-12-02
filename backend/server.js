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

// Chat inbox API: media re-download, conversations, team inbox, saved filters, SLA report, push, chat AI. -> routes/chat-inbox.js (B-5)
require('./routes/chat-inbox')(app, { MEDIA_REQUEST_TIMEOUT_MS, UPLOADS_DIR, chatAi, chatSla, chatViews, chatWorkspace, conversations, createAiDraft, db, emitToChat, emitToService, fs, getWaStatus: () => waStatus, io, mediaRequests, path, server, storedFilename, uploadsDir, vectorService, webPush });

// WhatsApp sources settings (groups / status / channels / broadcast). -> routes/wa-sources.js (B-5)
require('./routes/wa-sources')(app, { emitToService, getWaStatus: () => waStatus, io, sourceRefreshWaiters, waSources });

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
require('./routes/templates')(app, { db, emitToService, getWaStatus: () => waStatus, io, phoneFormatter });

// Group and contact management. -> routes/contacts.js (B-5)
require('./routes/contacts')(app, { db, getFinancialDNA, getFinancialTimeline, getLedgerDueMap });

// AI template and content refinement. -> routes/ai-content.js (B-5)
require('./routes/ai-content')(app, { aiService, cancelledProcesses, chatActions, db, emitToChat, getWaStatus: () => waStatus, io, requestWhatsAppDelete });

// Smart bulk delete of campaign messages. -> routes/bulk-delete.js (B-5)
require('./routes/bulk-delete')(app, { cancelledProcesses, chatActions, db, emitToChat, io, requestWhatsAppDelete });

// Scheduled campaigns. -> routes/campaigns.js (B-5)
require('./routes/campaigns')(app, { CampaignService, db, getActiveExecutionState, io, pausedProcesses, setCampaignPaused });

// AI auto-reply and hand-over control. -> routes/ai-control.js (B-5)
require('./routes/ai-control')(app, { aiService, db });

// AI provider keys and failover configuration. -> routes/ai-config.js (B-5)
const { PORT, ensurePortAvailable } = require('./routes/ai-config')(app, { Server, aiService, db, execSync, vectorService });

// AI semantic cache control (human in the loop). -> routes/ai-cache.js (B-5)
require('./routes/ai-cache')(app, { aiService, crypto, db, vectorService });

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
