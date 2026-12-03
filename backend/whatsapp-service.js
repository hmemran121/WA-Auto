const { Client, LocalAuth, MessageMedia } = require('whatsapp-web.js');
const { io } = require('socket.io-client');
const qrcode = require('qrcode');
const path = require('path');
const fs = require('fs-extra');
const { execSync } = require('child_process');
const ffmpeg = require('fluent-ffmpeg');
const ffmpegPath = require('ffmpeg-static');
const ffprobePath = require('ffprobe-static').path;

// Configure ffmpeg and ffprobe with absolute paths to node_modules
const ffmpegBinary = path.join(__dirname, 'node_modules', 'ffmpeg-static', 'ffmpeg.exe');
const ffprobeBinary = path.join(__dirname, 'node_modules', 'ffprobe-static', 'bin', 'win32', 'x64', 'ffprobe.exe');

// Fallback to auto-detected if absolute path doesn't exist (safety check)
const finalFfmpegPath = fs.existsSync(ffmpegBinary) ? ffmpegBinary : ffmpegPath;
const finalFfprobePath = fs.existsSync(ffprobeBinary) ? ffprobeBinary : (ffprobePath || 'ffprobe');

console.log('[WA-PRO] FFmpeg Path:', finalFfmpegPath);
console.log('[WA-PRO] FFprobe Path:', finalFfprobePath);

// Crash policy is installed below, once the WhatsApp client exists (Phase A-9).

// whatsapp-web.js 1.34.8 (npm registry, exact). The upstream socket-state fix for the new WhatsApp
// Web login page (#201990, after 1.34.8) is applied at install time from
// patches/whatsapp-web.js+1.34.8.patch (npm postinstall -> patch-package).
// 1.34.8 removed window.Store: core/whatsapp/store-compat.js provides it for our own page code.
const { exposeStoreCompat } = require('./core/whatsapp/store-compat');

const phoneFormatter = require('./utils/phoneFormatter');
const { DEFAULT_POLICY, classifyJid, isAllowed, shouldDownloadMedia } = require('./core/messaging/source-policy');

// WhatsApp sources policy (Settings > WhatsApp sources), pushed by the hub. Until it arrives only
// direct chats are accepted, so a group/status/channel can never leak in during start-up.
let sourcePolicy = { ...DEFAULT_POLICY };
const groupNameCache = new Map(); // group jid -> subject
const describeError = (err) => (err && (err.message || err.name)) || (typeof err === 'object' ? JSON.stringify(err) : String(err));

// Some media messages carry the JPEG thumbnail as base64 in `body`: never store that as text.
const BASE64_BODY = /^(\/9j\/|iVBORw0KGgo|UklGR)[A-Za-z0-9+/=\s]{200,}$/;
const cleanBody = (msg) => {
    const body = typeof msg?.body === 'string' ? msg.body : '';
    if (!body) return '';
    if (msg.hasMedia && (BASE64_BODY.test(body) || (body.length > 1000 && !/\s/.test(body)))) return '';
    return body;
};

// Messages dropped because their source is switched off: one summary line every 5 minutes.
const filteredCounts = {};
setInterval(() => {
    const parts = Object.entries(filteredCounts).filter(([, n]) => n > 0).map(([k, n]) => `${k} ${n}`);
    if (parts.length) console.log(`[WA-Service] Filtered (switched off in Settings) in the last 5 min: ${parts.join(', ')}`);
    Object.keys(filteredCounts).forEach((k) => { filteredCounts[k] = 0; });
}, 5 * 60 * 1000).unref();

// Media download for current WhatsApp Web (same approach as whatsapp-web.js v1.34.8
// resolveMediaBlob: let WhatsApp download/decrypt the file, then read it from its in-memory
// cache). whatsapp-web.js 1.34.6's own downloadMedia() fails on current WhatsApp Web ("r").
// Full message ids in WhatsApp's own format (see core/messaging/wa-ids.js)
const { jidToString, serializeMsgId, parseMsgId } = require('./core/messaging/wa-ids');

const MAX_MEDIA_BYTES = 25 * 1024 * 1024;
const downloadMediaSafe = async (msg) => {
    // whatsapp-web.js 1.34.6 builds msg.id._serialized, which current WhatsApp Web no longer
    // provides (renamed; fixed upstream in 1.34.8): it is often undefined, and Msg.get(undefined) /
    // getMessagesById([undefined]) throws the opaque "r". Look the message up by its stanza id.
    const ref = {
        serialized: serializeMsgId(msg.id),
        stanza: msg.id?.id || null,
        remote: jidToString(msg.id?.remote) || msg.from || null,
        fromMe: !!msg.id?.fromMe,
    };
    try {
        return await downloadByRef(ref);
    } catch (err) {
        if (!msg.id?._serialized) throw err;
        try {
            const media = await msg.downloadMedia(); // library path (needs the library's own serialized id)
            if (media && media.data) return { data: media.data, mimetype: media.mimetype, filename: media.filename || null };
        } catch (e2) {
            throw new Error(`${err.message}; fallback: ${describeError(e2)}`);
        }
        throw err;
    }
};

/** Download the media of a message identified by { serialized, stanza, remote }. Throws with a readable reason. */
const downloadByRef = async (ref) => {
    let reason = null;
    try {
        const res = await client.pupPage.evaluate(async (r, maxBytes) => {
            try {
                if (typeof window.require !== 'function') return { error: 'window.require is not available' };
                const { Msg, Chat } = window.require('WAWebCollections');
                const idOf = (m) => m && m.id && (m.id._serialized || m.id.$1 || (typeof m.id.toString === 'function' ? m.id.toString() : null));
                let m = null;
                if (r.serialized) {
                    try { m = Msg.get(r.serialized); } catch (e) { /* fall through */ }
                }
                if (!m && r.stanza) {
                    // 1) in the chat's loaded messages, 2) anywhere in WhatsApp Web's message store
                    try {
                        const chat = r.remote ? Chat.get(window.require('WAWebWidFactory').createWid(r.remote)) : null;
                        const list = chat && chat.msgs ? chat.msgs.getModelsArray() : [];
                        m = list.find((x) => x && x.id && x.id.id === r.stanza) || null;
                    } catch (e) { /* fall through */ }
                    if (!m) m = Msg.getModelsArray().find((x) => x && x.id && x.id.id === r.stanza) || null;
                }
                if (!m && r.serialized) {
                    try { m = (await Msg.getMessagesById([r.serialized]))?.messages?.[0] || null; } catch (e) { /* not found */ }
                }
                if (!m) return { error: 'message not found in WhatsApp Web', detail: { ...r } };
                if (!m.mediaData) return { error: 'message has no media data', detail: { type: m.type, id: idOf(m) } };
                const info = () => ({
                    type: m.type, id: idOf(m), stage: String(m.mediaData?.mediaStage || ''), hasDirectPath: !!m.directPath,
                    hasMediaKey: !!m.mediaKey, size: m.size || null,
                });
                if (m.mediaData.mediaStage === 'REUPLOADING') return { error: 'media is being re-uploaded by the sender', detail: info() };
                try {
                    await m.downloadMedia({ downloadEvenIfExpensive: true, rmrReason: 1, isUserInitiated: true });
                } catch (e) {
                    return {
                        error: `WhatsApp downloadMedia threw: ${(e && (e.message || e.name)) || String(e)}`,
                        detail: { str: String(e), stack: String((e && e.stack) || '').slice(0, 700), ...info() },
                    };
                }
                const stage = String(m.mediaData.mediaStage || '');
                if (stage.includes('ERROR') || stage === 'FETCHING') return { error: `media not downloadable (stage ${stage})`, detail: info() };
                let blob = null;
                try { blob = window.require('WAWebMediaInMemoryBlobCache').InMemoryMediaBlobCache.get(m.mediaObject?.filehash); } catch (e) { /* cache module moved */ }
                if (!blob && m.mediaObject?.mediaBlob) blob = m.mediaObject.mediaBlob.forceToBlob();
                if (!blob) return { error: 'media blob not available', detail: info() };
                if (blob.size > maxBytes) return { error: `media too large (${blob.size} bytes)` };
                const data = await new Promise((resolve, reject) => {
                    const fr = new FileReader();
                    fr.onload = () => resolve(String(fr.result).split(',')[1] || '');
                    fr.onerror = () => reject(fr.error);
                    fr.readAsDataURL(blob);
                });
                return { data, mimetype: m.mimetype || blob.type, filename: m.filename || null };
            } catch (e) {
                return { error: `page error: ${(e && (e.message || e.name)) || String(e)}`, detail: { str: String(e), stack: String((e && e.stack) || '').slice(0, 700) } };
            }
        }, ref, MAX_MEDIA_BYTES);
        if (res && res.data) return res;
        reason = res && res.error;
        if (res && res.detail) console.warn('[WA-Service] Media download detail:', JSON.stringify(res.detail));
    } catch (err) {
        reason = describeError(err);
    }
    throw new Error(reason || 'media unavailable');
};

// phone number -> resolved jid (often @lid): avoids a WhatsApp lookup on every history request
const jidCache = new Map();
const JID_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
// Numbers WhatsApp said have no account (getNumberId returned null): number -> time of the answer
const notOnWaCache = new Map();
const isKnownNotOnWhatsApp = (chatId) => {
    const pure = String(chatId || '').split('@')[0];
    const at = notOnWaCache.get(pure);
    return !!at && Date.now() - at < JID_CACHE_TTL_MS;
};

ffmpeg.setFfmpegPath(finalFfmpegPath);
ffmpeg.setFfprobePath(finalFfprobePath);

const getChromePath = () => {
    const paths = [
        // Linux Cloud VPS paths (Ubuntu/Debian)
        '/usr/bin/google-chrome-stable',
        '/usr/bin/google-chrome',
        '/usr/bin/chromium-browser',
        '/usr/bin/chromium',
        // Windows development paths
        'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
        'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
        'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe'
    ];
    for (const p of paths) {
        if (fs.existsSync(p)) {
            console.log(`[WA-PRO] Found Chrome/Edge at: ${p}`);
            return p;
        }
    }
    console.warn('[WA-PRO] Warning: Chrome/Edge not found in default paths. Relying on Puppeteer default.');
    return undefined; // Let puppeteer decide if not found
};

// Phase A-4: the hub only accepts this worker with the shared service token (see
// core/auth/service-token.js); without it the hub rejects the connection.
const { getServiceToken } = require('./core/auth/service-token');
const { resolveUploadPath } = require('./utils/uploads');
const socket = io(process.env.WA_HUB_URL || 'http://localhost:3001', {
    auth: { serviceToken: getServiceToken() },
});
socket.on('connect_error', (err) => {
    console.error(`[WA-PRO] Hub connection refused: ${err.message}`);
});

// --- MIME Extension Sanitizer (Windows Path Safe) ---
const getExtensionFromMime = (mimetype) => {
    if (!mimetype) return 'bin';
    const cleanMime = mimetype.split(';')[0].trim().toLowerCase();
    const map = {
        'image/jpeg': 'jpg',
        'image/png': 'png',
        'image/webp': 'webp',
        'image/gif': 'gif',
        'audio/ogg': 'ogg',
        'audio/mpeg': 'mp3',
        'audio/mp4': 'm4a',
        'audio/webm': 'webm',
        'video/mp4': 'mp4',
        'video/webm': 'webm',
        'application/pdf': 'pdf',
        'text/plain': 'txt',
        'text/vcard': 'vcf'
    };
    return map[cleanMime] || cleanMime.split('/')[1] || 'bin';
};

// --- Idempotency & Concurrency Locks (Zero Duplicate Sends) ---
const inFlightSendLocks = new Set();
const recentlySentCache = new Map();

// --- Intelligent Message Queueing (TTL: 10m) ---
let messageQueue = [];
const QUEUE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const MAX_QUEUE_SIZE = 50;

const addToQueue = (data) => {
    if (!data) return;
    // Idempotency: Prevent duplicate entries in offline queue
    if (data.queueId && messageQueue.some(m => m.queueId === data.queueId)) {
        console.log(`[WA-PRO] Message with queueId ${data.queueId} already in offline queue. Skipping duplicate.`);
        return;
    }
    const target = data.chatId || data.to;
    if (target && data.text && messageQueue.some(m => (m.chatId === target || m.to === target) && m.text === data.text)) {
        console.log(`[WA-PRO] Identical message to ${target} already in offline queue. Skipping duplicate.`);
        return;
    }

    if (messageQueue.length >= MAX_QUEUE_SIZE) {
        console.warn('[WA-PRO] Queue Full. Dropping oldest message.');
        messageQueue.shift();
    }
    messageQueue.push({ ...data, timestamp: Date.now() });
    console.log(`[WA-PRO] Message queued (${messageQueue.length} total). Reason: Client not ready.`);
};

const flushQueue = async () => {
    if (messageQueue.length === 0) return;
    if (lastState.state !== 'ready') return;

    console.log(`[WA-PRO] 🚀 Flushing queued messages (${messageQueue.length} total)...`);
    const now = Date.now();
    const toProcess = [...messageQueue];
    messageQueue = [];

    for (const msg of toProcess) {
        // Check TTL
        if (now - msg.timestamp > QUEUE_TTL_MS) {
            console.log(`[WA-PRO] Skipping stale queued message to ${msg.number || msg.chatId} (Expired)`);
            continue;
        }

        try {
            // DIRECT INVOCATION: Never emit back to socket; execute send handler sequentially with pacing
            await handleSendMessage(msg);
            await new Promise(r => setTimeout(r, 800)); // 800ms pacing gap between flushed messages
        } catch (flushErr) {
            console.error('[WA-PRO] Error in flushQueue dispatch:', flushErr.message);
        }
    }
};

const client = new Client({
    // whatsapp-web.js >= 1.34.8 no longer exposes window.Store; our page code still uses it
    evalOnNewDoc: exposeStoreCompat,
    authStrategy: new LocalAuth({
        clientId: "wa-auto-client",
        dataPath: path.join(__dirname, ".wwebjs_auth")
    }),
    authTimeoutMs: 60000,
    qrMaxRetries: 5,
    webVersionCache: {
        type: 'remote',
        remotePath: 'https://raw.githubusercontent.com/wppconnect-team/wa-version/main/html/{version}.html', 
    },
    puppeteer: {
        executablePath: getChromePath(),
        headless: true,
        handleSIGINT: false,
        args: [
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-dev-shm-usage',
            '--disable-accelerated-2d-canvas',
            '--no-first-run',
            '--no-zygote',
            '--disable-gpu',
            '--disable-extensions',
            '--disable-background-networking',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--disable-breakpad',
            '--disable-component-update',
            '--disable-domain-reliability',
            '--disable-sync',
            '--shm-size=1gb',
            // Added for stability and injection reliability (ENTERPRISE STANDARD)
            '--disable-features=IsolateOrigins,site-per-process,Translate,OptimizationHints',
            '--disable-ipc-flooding-protection',
            '--disable-renderer-backgrounding',
            '--disable-background-timer-throttling',
            '--disable-backgrounding-occluded-windows',
            '--no-pings',
            '--user-agent=Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36'
        ]
    }
});

// --- Zero-Crash Watchdog & Maintenance Layer ---
let watchdogInterval = null;
let consecutiveHealthFailures = 0;
let lastMaintenanceAt = Date.now();
const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24 Hours
const HEALTH_CHECK_INTERVAL_MS = 90 * 1000; // 90 Seconds
let consecutiveFatalErrors = 0; // NEW: Track send 't' errors

const startWatchdog = () => {
    if (watchdogInterval) clearInterval(watchdogInterval);
    
    console.log('[WA-Watchdog] 🛡️ Enterprise Health Sentinel started.');
    
    watchdogInterval = setInterval(async () => {
        if (lastState.state !== 'ready' || isInitializing) return;

        // 1. Predictive Maintenance Check
        if (Date.now() - lastMaintenanceAt > MAINTENANCE_INTERVAL_MS) {
            console.log('[WA-Watchdog] 🔄 Triggering scheduled daily maintenance recycling...');
            triggerAggressiveRestart("Scheduled Maintenance");
            return;
        }

        // 2. Proactive Health Check (Heartbeat)
        try {
            const state = await client.getState();
            if (state) {
                consecutiveHealthFailures = 0;
                // console.log('[WA-Watchdog] Heartbeat: Healthy');
            } else {
                throw new Error("Client state returned null/undfined");
            }
        } catch (err) {
            consecutiveHealthFailures++;
            console.warn(`[WA-Watchdog] ⚠️ Health check failure (${consecutiveHealthFailures}/2): ${err.message}`);
            
            if (consecutiveHealthFailures >= 2) {
                console.error('[WA-Watchdog] 🚨 Critical instability detected. Triggering self-healing restart...');
                triggerAggressiveRestart("Heartbeat Failure (Detached Frame)");
            }
        }
    }, HEALTH_CHECK_INTERVAL_MS);
};

const triggerAggressiveRestart = async (reason) => {
    console.log(`[WA-Service] 🚑 EXECUTING AGGRESSIVE RECOVERY. Reason: ${reason}`);
    
    if (watchdogInterval) clearInterval(watchdogInterval);
    watchdogInterval = null;
    consecutiveHealthFailures = 0;
    lastMaintenanceAt = Date.now(); // Reset maintenance clock

    try {
        await client.destroy();
    } catch (e) {
        console.warn('[WA-Service] Client destroy failed (already dead?):', e.message);
    }
    
    isInitializing = false;
    robustInitialize(0);
};

/**
 * PRODUCTION-GRADE: Ensures no orphan browser processes or stale lock files
 * are blocking the initialization.
 */
const ensureBrowserCleanState = async () => {
    console.log('[WA-Service] Running pre-init cleanup...');

    // Windows Specific: Kill orphan processes holding the session profile
    if (process.platform === 'win32') {
        try {
            console.log('[WA-Service] 🧹 Checking for orphan browser processes association...');
            // Target processes that have our session path or .wwebjs_auth in their command line
            const psCmd = `powershell -Command "Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*session-wa-auto-client*' -or $_.CommandLine -like '*.wwebjs_auth*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`;
            execSync(psCmd, { stdio: 'ignore' });
            await new Promise(r => setTimeout(r, 1000));
        } catch (e) {}
    }

    const sessionPath = path.join(__dirname, '.wwebjs_auth', 'session-wa-auto-client');
    const lockFiles = [
        path.join(sessionPath, 'SingletonLock'),
        path.join(sessionPath, 'SingletonSocket'),
        path.join(sessionPath, 'SingletonCookie'),
        path.join(sessionPath, 'DevToolsActivePort'),
        path.join(sessionPath, 'Default', 'SingletonLock'),
        path.join(sessionPath, 'Default', 'SingletonSocket'),
        path.join(sessionPath, 'Default', 'SingletonCookie'),
        path.join(sessionPath, 'Default', 'DevToolsActivePort')
    ];

    lockFiles.forEach(lockPath => {
        try {
            if (fs.existsSync(lockPath)) {
                console.log(`[WA-Service] 🧹 Removing stale lock file: ${lockPath}`);
                fs.unlinkSync(lockPath);
            }
        } catch (e) {
            console.warn(`[WA-Service] Failed to remove lock ${lockPath}:`, e.message);
        }
    });

    // Check if the directory is still locked by trying to rename/access it
    // This is an extra safety layer for enterprise-grade robustness
    try {
        const testFile = path.join(sessionPath, '.lock_test');
        fs.writeFileSync(testFile, 'lock_check');
        fs.unlinkSync(testFile);
    } catch (e) {
        console.warn('[WA-Service] ⚠️ Session directory might still be locked by another process.');
    }
};

const robustInitialize = async (retryCount = 0) => {
    if (isInitializing && retryCount === 0) {
        console.warn(`[WA-Service] ⚠️ Initialization SKIP: isInitializing=${isInitializing}, state=${lastState.state}`);
        return;
    }

    isInitializing = true;
    updateState('initial');

    try {
        // PRODUCTION-GRADE: Proactive Memory Management Pulse
        if (global.gc) {
            setInterval(() => {
                const startMem = Math.round(process.memoryUsage().rss / 1024 / 1024);
                global.gc();
                const endMem = Math.round(process.memoryUsage().rss / 1024 / 1024);
                console.log(`[WA-Pulse] 🧠 RAM Cleared: ${startMem}MB -> ${endMem}MB`);
            }, 1000 * 60 * 60); // Every hour
        }

        // --- Proactive Session Audit & Intelligent Migration ---
        const authBase = path.join(__dirname, '.wwebjs_auth');
        const sessionPath = path.join(authBase, 'session-wa-auto-client');
        const legacyPath = path.join(authBase, 'session');
        const migrationMarker = path.join(authBase, '.migrated_legacy');
        
        // Count files and check folder size to determine if it's a real session
        const getSessionQuality = (dir) => {
            try {
                if (!fs.existsSync(dir)) return 0;
                const levelDbPath = path.join(dir, 'Default', 'IndexedDB', 'https_web.whatsapp.com_0.indexeddb.leveldb');
                if (!fs.existsSync(levelDbPath)) return 0;
                const files = fs.readdirSync(levelDbPath);
                let totalSize = 0;
                files.forEach(f => {
                    try { totalSize += fs.statSync(path.join(levelDbPath, f)).size; } catch(e){}
                });
                return totalSize;
            } catch (e) { return 0; }
        };

        const activeQuality = getSessionQuality(sessionPath);
        const legacyQuality = getSessionQuality(legacyPath);
        
        console.log(`[WA-Service] Session Audit: ActiveQuality=${activeQuality}, LegacyQuality=${legacyQuality}`);

        // Migration occurs ONLY ONCE if legacy session exists, active is missing/empty, and hasn't been archived yet
        const needsLegacyMigration = !fs.existsSync(migrationMarker) && legacyQuality > 500000 && activeQuality < 100000;

        if (needsLegacyMigration) {
            console.log(`[WA-Service] 🚚 RELOCATING LEGACY CACHE: Moving robust data from 'session' (${legacyQuality}B) to 'session-wa-auto-client'...`);
            try {
                fs.emptyDirSync(sessionPath);
                fs.copySync(legacyPath, sessionPath);
                fs.writeFileSync(migrationMarker, Date.now().toString());
                const legacyBak = path.join(authBase, 'session_migrated_bak');
                if (fs.existsSync(legacyBak)) fs.removeSync(legacyBak);
                fs.moveSync(legacyPath, legacyBak);
                console.log(`[WA-Service] ✅ Legacy robust cache migrated and safely archived.`);
            } catch (e) {
                console.error(`[WA-Service] ❌ Migration failed:`, e.message);
            }
        }

        let hasSession = getSessionQuality(sessionPath) > 150000;

        if (hasSession) {
            console.log(`[WA-Service] 📦 Robust session detected. Attempting auto-connection...`);
            updateState('initial', 'Session detected. Resuming...');
        } else {
            console.warn(`[WA-Service] ⚠️ No robust session found. Manual login will likely be required.`);
            updateState('initial', 'No active session. Preparing QR code...');
        }

        console.log(`[WA-Service] Initializing client (Attempt ${retryCount + 1})...`);
        
        // Ensure clean state before start
        await ensureBrowserCleanState();
        
        await client.initialize();
        
        // Success: State will be updated by 'ready' event
    } catch (err) {
        console.error(`[WA-Service] Init error (Attempt ${retryCount + 1}):`, err.message);
        
        let errorMessage = err.message;

        // Handle browser already running
        if (err.message.includes('browser is already running') || 
            err.message.includes('userDataDir') ||
            err.message.includes('SingletonLock')) {
            console.error('[WA-Service] 🚨 FATAL: Browser lock persistence detected.');
            errorMessage = "Browser session is locked by another process. Retrying cleanup...";
            
            if (retryCount < 2) {
                console.log('[WA-Service] Retrying with aggressive cleanup...');
                await ensureBrowserCleanState();
                await new Promise(r => setTimeout(r, 3000)); // Delay for handles to release
                return robustInitialize(retryCount + 1);
            }
        }

        const lowerErr = (err.message || '').toLowerCase();
        if (lowerErr.includes('execution context was destroyed') || 
            lowerErr.includes('navigation') || 
            lowerErr.includes('navigating') ||
            lowerErr.includes('target closed') ||
            lowerErr.includes('detached') ||
            lowerErr.includes('protocol error')) {
            
            errorMessage = "Communication error with browser (Target closed / detached). Retrying...";
            if (retryCount < 3) {
                const delay = (retryCount + 1) * 3000; // Increased delay
                console.log(`[WA-Service] ⚠️ Critical communication failure. Retrying in ${delay}ms...`);
                await ensureBrowserCleanState();
                await new Promise(r => setTimeout(r, delay));
                return robustInitialize(retryCount + 1);
            }
        }

        updateState('error', errorMessage);
    }
};

// Global Error Shields
// Phase A-9: uncaught exception -> close Chromium (best effort, 5 s cap), exit(1), PM2 restarts.
// Unhandled rejections stay log-only (whatsapp-web.js emits many harmless ones).
require('./core/process/fatal-handlers').installFatalHandlers('whatsapp-service.js', {
    cleanup: () => client.destroy(),
});


let lastState = { state: 'initial', data: null };
let initAttempts = 0;
let isInitializing = false;
// A manual device logout is running: skip the 'ready' guard that would otherwise reject the request
// while the browser is being torn down mid-restart.
let logoutInProgress = false;
const MAX_INIT_ATTEMPTS = 3;

const updateState = (state, data = null) => {
    // If state is 'ready', try to bundle account info if it was already fetched
    const payload = { state, data };
    if (state === 'ready' && client.info) {
        payload.accountInfo = {
            wid: client.info.wid._serialized,
            number: client.info.wid.user,
            name: client.info.pushname,
            platform: client.info.platform
        };
    }

    lastState = payload;
    if (state === 'ready' || state === 'authenticated' || state === 'error') {
        isInitializing = false;
        if (state === 'ready') {
            initAttempts = 0;
            // Auto-flush queue when ready
            flushQueue();
        }
    }
    socket.emit('service_status_update', lastState);
};

// Health Check and Auto-Recovery (Enterprise Memory Guard)
setInterval(() => {
    // 1. Connection Recovery
    if (lastState.state === 'initial' && !isInitializing && initAttempts < MAX_INIT_ATTEMPTS) {
        const sessionExists = fs.existsSync(path.join(__dirname, '.wwebjs_auth', 'session-wa-auto-client'));
        if (sessionExists) {
            console.log('[WA-Service] Health Check: Client is "initial" but session exists. Attempting auto-init...');
            initAttempts++;
            robustInitialize().catch(err => {
                console.error('[WA-Service] Auto-init failed:', err.message);
            });
        }
    }

    // 2. Memory Shield
    const rss = process.memoryUsage().rss / 1024 / 1024;
    const RAM_LIMIT = parseInt(process.env.MAX_BROWSER_RAM_MB) || 1200;
    if (rss > RAM_LIMIT) { 
        console.log(`[WA-Service] 🛡️ Memory Guard: RSS is ${Math.round(rss)}MB. Limit: ${RAM_LIMIT}MB. Pulsing Garbage Collection...`);
        if (global.gc) {
            global.gc();
            const afterGc = process.memoryUsage().rss / 1024 / 1024;
            console.log(`[WA-Service] 🛡️ Memory Guard: RSS after GC is ${Math.round(afterGc)}MB.`);
            
            // Critical Recovery: If memory is still extremely high (> 2X limit), log a critical warning
            if (afterGc > RAM_LIMIT * 2) {
                console.warn('[WA-Service] 🚨 CRITICAL: Persistent High Memory detected. Consider manual service_restart.');
            }
        }
    }
}, 60000); // Check every 60 seconds (optimized for long-running)

// Audio conversion utility (WEBM/MP3/WAV -> OGG Opus)
const convertAudioToOgg = (inputPath) => {
    return new Promise((resolve, reject) => {
        // Double ensure paths are set
        ffmpeg.setFfmpegPath(ffmpegPath);
        ffmpeg.setFfprobePath(ffprobePath);

        // Generate isolated unique temporary output path to prevent overwriting original files
        const dir = path.dirname(inputPath);
        const tempName = `temp_ptt_${Date.now()}_${Math.random().toString(36).substring(2, 8)}.ogg`;
        const outputPath = path.join(dir, tempName);
        console.log(`[WA-PRO] Converting ${path.basename(inputPath)} to isolated temporary OGG: ${tempName}...`);

        ffmpeg(inputPath)
            .setFfmpegPath(ffmpegPath) // Instance-level path set for Windows robustness
            .toFormat('ogg')
            .audioCodec('libopus')
            .audioChannels(1)
            .on('end', () => {
                console.log('[WA-PRO] Audio Conversion SUCCESS');
                resolve(outputPath);
            })
            .on('error', (err) => {
                console.error('[WA-PRO] Audio Conversion ERROR:', err.message);
                reject(err);
            })
            .save(outputPath);
    });
};

// 🛡️ Enterprise Resilient Socket Message Queue (Zero Message Loss)
const pendingSocketMessagesQueue = [];

function emitOrQueueMessage(event, payload) {
    if (socket.connected) {
        socket.emit(event, payload);
    } else {
        console.warn(`[WA-Service] ⚠️ Socket disconnected during ${event}. Queueing message for retry on reconnect...`);
        pendingSocketMessagesQueue.push({ event, payload, timestamp: Date.now() });
    }
}

socket.on('connect', () => {
    console.log('[WA-Service] Connected to API Hub');
    socket.emit('service_status_update', lastState);

    // Flush any pending messages that arrived while disconnected
    if (pendingSocketMessagesQueue.length > 0) {
        console.log(`[WA-Service] 🔄 Flushing ${pendingSocketMessagesQueue.length} pending socket messages to API Hub...`);
        while (pendingSocketMessagesQueue.length > 0) {
            const item = pendingSocketMessagesQueue.shift();
            socket.emit(item.event, item.payload);
        }
    }
});

socket.on('disconnect', () => {
    console.log('[WA-Service] Disconnected from API Hub. Reconnecting...');
});

socket.on('service_source_policy', (policy) => {
    if (!policy || typeof policy !== 'object') return;
    sourcePolicy = { ...DEFAULT_POLICY, ...policy, allowedGroups: policy.allowedGroups || {} };
    const groups = sourcePolicy.groups === 'selected' ? `${Object.keys(sourcePolicy.allowedGroups).length} selected` : sourcePolicy.groups;
    console.log(`[WA-Service] Source policy: groups=${groups}, status=${sourcePolicy.status}, channels=${sourcePolicy.channels}, broadcast=${sourcePolicy.broadcast}`);
});

// Groups / channels this account is in, for the Settings list (new ones are registered OFF by the hub)
socket.on('service_list_sources', async () => {
    try {
        if (!client?.pupPage || lastState.state !== 'ready') return socket.emit('service_sources_result', { sources: [] });
        const sources = await client.pupPage.evaluate(() => {
            const out = [];
            const models = window.Store?.Chat?.getModelsArray ? window.Store.Chat.getModelsArray() : [];
            for (const c of models) {
                const jid = c?.id?._serialized || '';
                if (jid.endsWith('@g.us') || jid.endsWith('@newsletter')) {
                    out.push({ jid, name: c.formattedTitle || c.name || c.groupMetadata?.subject || null });
                }
            }
            return out;
        });
        const mapped = sources.map((src) => {
            const { kind, chatKey } = classifyJid(src.jid);
            if (src.name) groupNameCache.set(src.jid, src.name);
            return { jid: src.jid, chatKey, kind, name: src.name };
        });
        socket.emit('service_sources_result', { sources: mapped });
    } catch (err) {
        console.error('[WA-Service] Could not list groups/channels:', describeError(err));
        socket.emit('service_sources_result', { sources: [] });
    }
});

console.log('[WA-Service] Starting WhatsApp Service...');

client.on('qr', async (qr) => {
    console.log('[WA-Service] QR Received');
    try {
        const url = await qrcode.toDataURL(qr);
        updateState('qr', url);
    } catch (err) {
        console.error('[WA-Service] QR Error:', err);
        updateState('error', 'Critical Error: Failed to generate QR code image.');
    }
});

client.on('ready', async () => {
    console.log('[WA-Service] READY');
    isInitializing = false;
    initAttempts = 0; // Reset attempts on success
    
    // Professional Metadata Sync
    let accountInfo = null;
    try {
        if (client.info) {
            accountInfo = {
                wid: client.info.wid._serialized,
                number: client.info.wid.user,
                name: client.info.pushname,
                platform: client.info.platform
            };
            console.log(`[WA-Service] Account Info: ${accountInfo.name} (${accountInfo.number}) on ${accountInfo.platform}`);
            socket.emit('service_account_info', accountInfo);
        }
    } catch (e) {
        console.error('[WA-Service] Error fetching account info:', e.message);
    }

    updateState('ready', accountInfo);
    startWatchdog();
});

client.on('authenticated', () => {
    console.log('[WA-Service] AUTHENTICATED');
    updateState('authenticated');

    // Resiliency: If ready does not fire within 12s due to WA Web sync race-condition, verify and force ready safely
    setTimeout(async () => {
        if (lastState.state === 'authenticated' && client.pupPage) {
            try {
                const evalPromise = client.pupPage.evaluate(() => typeof window.Store !== 'undefined');
                const timeoutPromise = new Promise((_, reject) => setTimeout(() => reject(new Error('eval timeout')), 3000));
                const isReady = await Promise.race([evalPromise, timeoutPromise]).catch(() => false);
                if (isReady && !client.info) {
                    console.log('[WA-Service] ⚡ Session verified active in browser. Emitting READY...');
                    const info = await client.pupPage.evaluate(() => {
                        return { ...window.Store.Conn?.serialize?.(), wid: window.Store.User?.getMaybeMePnUser?.() || window.Store.User?.getMaybeMeLidUser?.() };
                    }).catch(() => ({}));
                    try {
                        const ClientInfo = require(path.join(__dirname, 'node_modules', 'whatsapp-web.js', 'src', 'structures', 'ClientInfo'));
                        client.info = new ClientInfo(client, info);
                    } catch (ciErr) {
                        client.info = { pushname: 'WhatsApp User', platform: 'web' };
                    }
                    client.emit('ready');
                }
            } catch (err) {
                console.warn('[WA-Service] Auth recovery notice:', err.message);
            }
        }
    }, 12000);
});

client.on('auth_failure', (msg) => {
    console.error('[WA-Service] AUTH FAILURE', msg);
    // Distinct state (not 'error') so the UI can say WHY (session expired / invalid session)
    // and offer the two real remedies: retry the link, or clear + re-link.
    updateState('auth_failure', msg);
});

client.on('message', async (msg) => {
    // Source filter FIRST: switched-off groups/status/channels/broadcasts cost nothing (no media
    // download, no contact lookup) and never reach the hub.
    const source = classifyJid(msg.from);
    if (!isAllowed(sourcePolicy, source.kind, source.jid)) {
        filteredCounts[source.kind] = (filteredCounts[source.kind] || 0) + 1;
        return;
    }
    if (source.kind !== 'direct') return forwardSourceMessage(msg, source);

    console.log('[WA-Service] Message received from:', msg.from);
    let from = await resolveRealPhoneNumber(msg.from, msg);
    let text = cleanBody(msg);

    let notifyName = msg._data?.notifyName || null;
    try {
        const contact = await msg.getContact();
        if (contact) {
            if (!notifyName) notifyName = contact.name || contact.pushname;
            if ((!from || phoneFormatter.isLid(from)) && contact.number) {
                from = contact.number;
            }
        }
    } catch (cErr) { }
    let mediaData = null;
    let quotedMsgBody = null;

    if (msg.hasMedia) {
        try {
            const media = await downloadMediaSafe(msg);
            if (media) {
                mediaData = {
                    mimetype: media.mimetype,
                    data: media.data,
                    filename: `${Date.now()}-${msg.id.id}.${getExtensionFromMime(media.mimetype)}`
                };
            }
        } catch (err) {
            console.error(`[WA-Service] Media download failed (direct chat, type=${msg.type}, id=${msg.id?.id}): ${describeError(err)}`);
        }
    }
    const MEDIA_LABEL = { image: '📷 Photo', video: '🎥 Video', audio: '🎵 Voice message', ptt: '🎵 Voice message', document: '📄 Document', sticker: '🏷️ Sticker' };
    const mediaTypeHint = msg.hasMedia && !mediaData ? (msg._data?.mimetype || msg.mimetype || null) : null;

    if (msg.hasMedia && !mediaData && !text) text = MEDIA_LABEL[msg.type] || '📎 Media';

    let metadata = null;
    if (msg.type === 'vcard') {
        const vcf = msg.body;
        const nameMatch = vcf.match(/FN(?:;.*)?:(.*)/);
        const telMatch = vcf.match(/waid=(\d+)/);
        metadata = JSON.stringify({
            name: nameMatch ? nameMatch[1].trim() : 'Contact',
            phone: telMatch ? telMatch[1].trim() : ''
        });
    } else if (msg.type === 'location') {
        metadata = JSON.stringify({
            lat: msg.location.latitude,
            lng: msg.location.longitude,
            name: msg.body || 'Location'
        });
    }

    let quotedMsgId = null;

    if (msg.hasQuotedMsg) {
        try {
            const quotedMsg = await msg.getQuotedMessage();
            quotedMsgBody = quotedMsg.body;
            quotedMsgId = serializeMsgId(quotedMsg.id);
        } catch (qErr) {
            console.error('[WA-Service] Quoted message fetch error:', qErr);
        }
    }

    emitOrQueueMessage('service_new_message', {
        from,
        text,
        whatsappId: serializeMsgId(msg.id),
        media: mediaData,
        notifyName: notifyName || msg._data?.notifyName || 'Customer',
        quotedMsg: quotedMsgBody,
        quotedMsgId: quotedMsgId,
        metadata: metadata,
        // media that could not be downloaded now: stored as a placeholder, retryable later
        ...(mediaTypeHint || (msg.hasMedia && !mediaData) ? { mediaTypeHint: mediaTypeHint || 'application/octet-stream' } : {}),
    });
});

/* Button/Carousel response handler removed */

/** Group / status / channel / broadcast message that the policy allows: forward with sender + chat info. */
const forwardSourceMessage = async (msg, source) => {
    try {
        const authorJid = msg.author || msg.id?.participant?._serialized || null;
        const senderNumber = authorJid ? await resolveRealPhoneNumber(authorJid, msg) : null;
        let chatName = groupNameCache.get(source.jid) || null;
        if (!chatName && source.kind === 'group') {
            try { chatName = (await msg.getChat())?.name || null; } catch (e) { /* name is optional */ }
            if (chatName) groupNameCache.set(source.jid, chatName);
        }
        let mediaData = null;
        if (msg.hasMedia && shouldDownloadMedia(sourcePolicy, source.kind, source.jid)) {
            try {
                const media = await downloadMediaSafe(msg);
                if (media) mediaData = { mimetype: media.mimetype, data: media.data };
            } catch (err) {
                console.error(`[WA-Service] Media download failed (${source.kind} ${source.chatKey}, type=${msg.type}, id=${msg.id?.id}): ${describeError(err)}`);
            }
        }
        const label = { image: '📷 Photo', video: '🎥 Video', audio: '🎵 Voice message', ptt: '🎵 Voice message', document: '📄 Document', sticker: '🏷️ Sticker' };
        const text = cleanBody(msg) || (msg.hasMedia && !mediaData ? (label[msg.type] || '📎 Media') : '');
        if (!text && !mediaData) return;
        let quotedMsg = null;
        if (msg.hasQuotedMsg) {
            try { quotedMsg = (await msg.getQuotedMessage())?.body || null; } catch (e) { /* optional */ }
        }
        emitOrQueueMessage('service_new_message', {
            chatKind: source.kind,
            chatKey: source.chatKey,
            jid: source.jid,
            chatName,
            from: source.chatKey,
            text,
            whatsappId: serializeMsgId(msg.id),
            media: mediaData,
            senderNumber: senderNumber || null,
            senderName: msg._data?.notifyName || null,
            quotedMsg,
        });
    } catch (err) {
        console.error(`[WA-Service] ${source.kind} message error: ${describeError(err)}`);
    }
};

client.on('message_reaction', async (reaction) => {
    console.log('[WA-Service] Message reaction received');
    socket.emit('service_message_reaction', {
        whatsappId: serializeMsgId(reaction.msgId),
        reaction: reaction.reaction,
        senderId: reaction.senderId
    });
});

client.on('message_create', async (msg) => {
    if (msg.fromMe) {
        // Typed on the phone into a group/channel: store it only if that source is switched on
        const target = classifyJid(msg.to?._serialized || msg.to);
        if (target.kind !== 'direct') {
            if (!isAllowed(sourcePolicy, target.kind, target.jid)) return;
            socket.emit('service_outgoing_message_created', {
                chatKind: target.kind, chatKey: target.chatKey, jid: target.jid,
                whatsappId: serializeMsgId(msg.id), body: msg.body, ack: msg.ack || 1, timestamp: msg.timestamp,
            });
            return;
        }
        try {
            // The RECIPIENT of our own message (msg.getContact() would be us)
            let recipient = msg.to ? await resolveRealPhoneNumber(msg.to?._serialized || msg.to, null) : '';
            socket.emit('service_outgoing_message_created', {
                whatsappId: serializeMsgId(msg.id),
                stanzaId: msg.id?.id,
                to: recipient || msg.to,
                body: msg.body,
                ack: msg.ack || 1,
                timestamp: msg.timestamp
            });
        } catch (e) {
            console.error('[WA-Service] message_create error:', e.message);
        }
    }
});

client.on('message_ack', (msg, ack) => {
    socket.emit('service_message_ack', {
        whatsappId: serializeMsgId(msg.id),
        ack,
        to: msg.to?._serialized || msg.to
    });
});

client.on('disconnected', (reason) => {
    console.log('[WA-Service] Disconnected:', reason);
    // During a manual device logout this disconnect is expected - the state was already set to
    // 'initial', and re-initialization is under way. Skip the spurious 'error'.
    if (logoutInProgress) return;
    updateState('error', `Disconnected: ${reason}`);
});

// Helper to delete folder recursively (for session clearing)
const deleteFolderRecursive = (folderPath) => {
    if (fs.existsSync(folderPath)) {
        fs.readdirSync(folderPath).forEach((file) => {
            const curPath = path.join(folderPath, file);
            if (fs.lstatSync(curPath).isDirectory()) {
                deleteFolderRecursive(curPath);
            } else {
                fs.unlinkSync(curPath);
            }
        });
        fs.rmdirSync(folderPath);
    }
};

socket.on('service_restart', async (data = {}) => {
    console.log('[WA-Service] Restarting client... Clear Session:', data.clearSession);
    
    // Reset initialization state on manual restart to prevent race-condition skips
    isInitializing = false;
    initAttempts = 0;
    
    updateState('initial');
    try {
        await client.destroy();
        console.log('[WA-Service] Client destroyed.');

        if (data.clearSession) {
            const sessionPath = path.join(__dirname, '.wwebjs_auth', 'session-wa-auto-client');
            console.log(`[WA-Service] Clearing session data at: ${sessionPath}`);
            try {
                // Ensure browser is dead before deleting files
                if (process.platform === 'win32') {
                    const psCmd = `powershell -Command "Get-CimInstance Win32_Process -Filter \\"Name LIKE '%chrome%' OR Name LIKE '%chromium%'\\" | Where-Object { $_.CommandLine -like '*session-wa-auto-client*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"`;
                    execSync(psCmd, { stdio: 'ignore' });
                    await new Promise(r => setTimeout(r, 1000));
                }
                deleteFolderRecursive(sessionPath);
                console.log('[WA-Service] Session data cleared successfully.');
            } catch (err) {
                console.error('[WA-Service] Error clearing session data:', err.message);
            }
        }
    } catch (e) {
        console.error('[WA-Service] Error during client destroy/restart:', e.message);
    }
    
    // Safety delay before re-init
    await new Promise(r => setTimeout(r, 2000));

    console.log('[WA-Service] Reinitializing client...');
    robustInitialize().catch(err => console.error('[WA-Service] Init error:', err));
});

// "Log out of WhatsApp on the device": unlinks the paired session for good (client.logout()
// triggers WhatsApp's own logout + LocalAuth.clearSession()). The hub forgets the account
// (wa-logout handler). If the browser is already gone (state not 'ready'), fall back to the
// destructive path: clear the session folder and restart, so the UI never gets stranded.
socket.on('service_wa_logout', async () => {
    if (logoutInProgress) {
        console.log('[WA-Service] Logout already in progress, ignoring duplicate request.');
        return;
    }
    console.log('[WA-Service] Unlinking WhatsApp device (wa_logout)...');
    logoutInProgress = true;
    const wasReady = lastState.state === 'ready' && !!client.pupPage; // capture BEFORE the state flips below
    updateState('initial');
    try {
        if (!wasReady) {
            console.log('[WA-Service] Browser not ready for a graceful logout - clearing session files and restarting instead.');
            deleteFolderRecursive(path.join(__dirname, '.wwebjs_auth', 'session-wa-auto-client'));
            isInitializing = false;
            initAttempts = 0;
            try { await client.destroy(); } catch (e) { /* already gone */ }
            await new Promise(r => setTimeout(r, 2000));
            robustInitialize().catch(err => console.error('[WA-Service] Init error:', err.message));
            return;
        }
        await client.logout();
        console.log('[WA-Service] Device unlinked. Reinitializing the client for a fresh QR...');
        await new Promise(r => setTimeout(r, 2000));
        robustInitialize().catch(err => console.error('[WA-Service] Init error:', err.message));
    } catch (err) {
        console.error('[WA-Service] Graceful logout failed, falling back to session clear + restart:', err.message);
        deleteFolderRecursive(path.join(__dirname, '.wwebjs_auth', 'session-wa-auto-client'));
        isInitializing = false;
        initAttempts = 0;
        try { await client.destroy(); } catch (e) { /* already gone */ }
        await new Promise(r => setTimeout(r, 2000));
        robustInitialize().catch(err => console.error('[WA-Service] Init error:', err.message));
    } finally {
        logoutInProgress = false;
    }
});

// --- REAL PHONE NUMBER RESOLUTION (LID -> Phone) ---
const resolveRealPhoneNumber = async (rawJid, msgObj = null) => {
    if (!rawJid || typeof rawJid !== 'string') return '';
    if (rawJid.includes('@g.us')) return rawJid.replace('@g.us', '');

    const pure = rawJid.split('@')[0].replace(/[^\d]/g, '');
    // If it is standard international phone number and not a LID
    if (!rawJid.includes('@lid') && !phoneFormatter.isLid(pure)) {
        return pure;
    }

    // It is a LID or has @lid suffix. Resolve underlying phone number.
    const ownNumber = client?.info?.wid?.user || null;
    try {
        // msg.getContact() is the AUTHOR: for our own messages that is us, not the recipient
        if (msgObj && !msgObj.fromMe && typeof msgObj.getContact === 'function') {
            const contact = await msgObj.getContact();
            if (contact?.number && !phoneFormatter.isLid(contact.number) && contact.number !== ownNumber) {
                console.log(`[WA-PRO] LID Resolved via msg.getContact: ${rawJid} -> ${contact.number}`);
                return contact.number;
            }
        }

        if (client?.pupPage) {
            const resolved = await client.pupPage.evaluate(async (jid) => {
                try {
                    const wid = window.Store?.WidFactory?.createWid(jid);
                    if (wid && window.Store?.LidUtils) {
                        const pnWid = window.Store.LidUtils.getPhoneNumber(wid);
                        if (pnWid?.user) return pnWid.user;
                    }
                    if (window.WWebJS?.enforceLidAndPnRetrieval) {
                        const res = await window.WWebJS.enforceLidAndPnRetrieval(jid);
                        if (res?.phone?.user) return res.phone.user;
                    }
                } catch (e) { }
                return null;
            }, rawJid.includes('@') ? rawJid : `${pure}@lid`);

            if (resolved && resolved !== ownNumber) {
                console.log(`[WA-PRO] LID Resolved via Browser Store: ${rawJid} -> ${resolved}`);
                return resolved;
            }
            // Reverse of the history cache: a number we already resolved to this LID
            for (const [number, entry] of jidCache) {
                if (entry.jid === rawJid && number !== ownNumber) return number;
            }
        }
    } catch (e) {
        console.warn(`[WA-PRO] LID resolution warning for ${rawJid}:`, e.message);
    }

    return pure;
};

// --- INTELLIGENT JID RESOLUTION (GLOBAL) ---
const resolveChatId = async (id) => {
    if (!id || typeof id !== 'string') return null;
    
    const cleanId = id.trim();
    if (cleanId === '@c.us' || cleanId === '@g.us' || cleanId === '@lid') {
        console.warn(`[WA-PRO] Rejecting malformed JID: ${cleanId}`);
        return null;
    }

    const rawDigits = cleanId.split('@')[0].replace(/[^\d]/g, '');
    if (!rawDigits) return null;

    // 🔒 LID GUARD: 15-17 digit WhatsApp LIDs MUST use @lid suffix to prevent "No LID for user" errors!
    if (phoneFormatter.isLid(rawDigits) || cleanId.endsWith('@lid')) {
        console.log(`[WA-PRO] LID Pattern detected: ${cleanId} -> ${rawDigits}@lid`);
        return `${rawDigits}@lid`;
    }

    // 1. Check if it's a group
    if (cleanId.endsWith('@g.us')) {
        return cleanId;
    }

    // 2. Format phone number to international standard (e.g. 017... -> 88017...)
    const pureNumber = phoneFormatter.formatNumber(rawDigits) || rawDigits;

    // 3. Proactive Resolution via whatsapp-web.js getNumberId (cached: one lookup per number per 6 h)
    const cached = jidCache.get(pureNumber);
    if (cached && Date.now() - cached.at < JID_CACHE_TTL_MS) return cached.jid;
    if (isKnownNotOnWhatsApp(pureNumber)) return `${pureNumber}@c.us`;
    try {
        const numberId = await client.getNumberId(pureNumber);
        if (numberId && numberId._serialized) {
            console.log(`[WA-PRO] JID Resolved via getNumberId: ${cleanId} -> ${numberId._serialized}`);
            jidCache.set(pureNumber, { jid: numberId._serialized, at: Date.now() });
            notOnWaCache.delete(pureNumber);
            return numberId._serialized;
        }
        if (numberId === null) {
            // WhatsApp answered: no account for this number (campaign sends skip it)
            notOnWaCache.set(pureNumber, Date.now());
            if (notOnWaCache.size > 20000) notOnWaCache.delete(notOnWaCache.keys().next().value);
        }
    } catch (e) {
        console.warn(`[WA-PRO] getNumberId resolution warning for ${pureNumber}:`, e.message);
    }

    // Default to @c.us for standard numbers
    return `${pureNumber}@c.us`;
};

const handleSendMessage = async (data) => {
    if (!data) return;

    // --- ZERO DUPLICATE SEND GUARD (IDEMPOTENCY) ---
    const idempotencyKey = data.queueId 
        ? `qid_${data.queueId}` 
        : (data.reqId ? `req_${data.reqId}` : `msg_${data.chatId || data.to}_${(data.text || '').substring(0, 30)}`);

    if (inFlightSendLocks.has(idempotencyKey)) {
        console.warn(`[WA-PRO] 🛑 Duplicate send prevented (In-Flight lock active): ${idempotencyKey}`);
        return;
    }

    if (!data.allowDuplicate && recentlySentCache.has(idempotencyKey)) {
        const sentTime = recentlySentCache.get(idempotencyKey);
        if (Date.now() - sentTime < 15000) {
            console.warn(`[WA-PRO] 🛑 Duplicate send prevented (Recently sent within 15s): ${idempotencyKey}`);
            return;
        }
    }

    inFlightSendLocks.add(idempotencyKey);

    try {
        // --- QUEUE GUARD ---
        // If client is not ready, queue the message for later
        if (lastState.state !== 'ready') {
            addToQueue(data);
            return;
        }

        // RESOLVE JID DYNAMICALLY
        const targetChatId = await resolveChatId(data.chatId || data.to);
        if (!targetChatId) {
            throw new Error(`Invalid Target Chat ID provided: ${data.chatId}`);
        }

        // Campaign send to a number WhatsApp has no account for: do not try (failed sends to
        // unregistered numbers are a ban signal). Only the campaign is told; no failed chat row.
        if (data.schedulerTracked && data.reqId && data.campaignId && targetChatId.endsWith('@c.us') && isKnownNotOnWhatsApp(targetChatId)) {
            console.log(`[WA-PRO] ⏭ Campaign send skipped, not on WhatsApp: ${targetChatId}`);
            socket.emit('scheduler_msg_error', { reqId: data.reqId, error: 'Number is not on WhatsApp', notOnWhatsApp: true });
            return;
        }

        // --- PRE-SEND HEALTH CHECK (Law 14.3/14.4) ---
        try {
            const state = await client.getState();
            if (state !== 'CONNECTED') {
                console.warn(`[WA-PRO] ⚠️ Health Check: Client state is ${state}. Queuing message.`);
                addToQueue(data);
                return;
            }
        } catch (e) {
            console.warn('[WA-PRO] ⚠️ Health Check: Failed to get state. Assuming disconnected.');
            addToQueue(data);
            return;
        }

        const processSpintax = (msgText) => {
            if (!msgText) return msgText;
            let processed = msgText;
            // Process nested spintax by repeatedly applying the regex until no more changes occur
            let lastProcessed;
            do {
                lastProcessed = processed;
                processed = processed.replace(/\{([^{}]+)\}/g, (match, contents) => {
                    const spinOptions = contents.split('|');
                    return spinOptions[Math.floor(Math.random() * spinOptions.length)];
                });
            } while (processed !== lastProcessed);

            return processed;
        };

        const processVariables = (msgText, contactData) => {
            if (!msgText) return msgText;
            let processed = msgText;

            // Basic mappings
            const name = contactData.contactName || contactData.name || 'Customer';
            const firstName = name.split(' ')[0];
            const phone = contactData.to || contactData.number || '';
            const city = contactData.city || '';
            const companyName = contactData.companyName || '';
            const address = contactData.address || '';
            const email = contactData.email || '';
            const lastPurchase = contactData.lastPurchase || '';

            processed = processed.replace(/\{\{name\}\}/gi, name);
            processed = processed.replace(/\{\{firstName\}\}/gi, firstName);
            processed = processed.replace(/\{\{phone\}\}/gi, phone);
            processed = processed.replace(/\{\{city\}\}/gi, city);
            processed = processed.replace(/\{\{companyName\}\}/gi, companyName);
            processed = processed.replace(/\{\{address\}\}/gi, address);
            processed = processed.replace(/\{\{email\}\}/gi, email);
            processed = processed.replace(/\{\{lastPurchase\}\}/gi, lastPurchase);

            return processed;
        };

        let { chatId: rawChatId, text: msgText, options: msgOptions = {}, mediaPath: msgMediaPath, quotedMessageId, mediaType: incomingMediaType, attachments = [] } = data;

        // Process Spintax and Variables before sending
        msgText = processSpintax(msgText);
        msgText = processVariables(msgText, data);

        // Handle backward compatibility (single mediaPath -> attachments array)
        if (msgMediaPath && attachments.length === 0) {
            attachments.push({ url: msgMediaPath, type: incomingMediaType });
        }

        // Robust MIME detection FALLBACK
        const getMimeFromExt = (filePath) => {
            const ext = path.extname(filePath).toLowerCase();
            const map = {
                '.jpg': 'image/jpeg',
                '.jpeg': 'image/jpeg',
                '.png': 'image/png',
                '.gif': 'image/gif',
                '.pdf': 'application/pdf',
                '.mp4': 'video/mp4',
                '.ogg': 'audio/ogg; codecs=opus',
                '.webm': 'audio/webm'
            };
            return map[ext] || 'application/octet-stream';
        };

        console.log(`[WA-PRO] SEND ATTEMPT: ${targetChatId} (Original: ${rawChatId}) | Attachments: ${attachments.length} | Quote: ${quotedMessageId}`);



        let tempFiles = [];

        const sendOptions = { ...msgOptions };
        if (quotedMessageId) {
            sendOptions.quotedMessageId = quotedMessageId;
        }

        try {
            let anySent = false;
            let textConsumed = false;

            if (attachments.length > 0) {
                // Loop through each attachment
                for (let i = 0; i < attachments.length; i++) {
                    const attach = attachments[i];
                    let mediaObject;
                    let isOgg = false; // Lifted scope
                    let finalCaption = null;
                    let finalMediaType = null;
                    const currentSendOptions = { ...msgOptions };
                    if (quotedMessageId) currentSendOptions.quotedMessageId = quotedMessageId;

                    if (attach.type === 'location') {
                        console.log(`[WA-PRO] Location Attachment detected: ${attach.name} (Lat: ${attach.lat}, Lng: ${attach.lng})`);
                        const { Location } = require('whatsapp-web.js');
                        // Use Number() to retain maximum precision provided by the frontend instead of parseFloat
                        mediaObject = new Location(Number(attach.lat) || 0, Number(attach.lng) || 0, attach.name || 'Shared Location');
                        finalMediaType = 'location';

                        // Note: Locations do not support native captions in WA. Text will be sent separately.
                        // Do NOT set textConsumed = true here so it triggers the standalone text block.
                    } else if (attach.type === 'vcard') {
                        const vName = attach.name || 'Unknown Contact';
                        const vPhone = attach.phone ? String(attach.phone).replace(/\D/g, '') : '';

                        console.log(`[WA-PRO] VCard Attachment detected: ${vName} (${vPhone})`);

                        if (!vPhone) {
                            console.warn(`[WA-PRO] VCard skipped: No valid phone number for ${vName}`);
                            continue;
                        }

                        mediaObject = `BEGIN:VCARD\nVERSION:3.0\nFN:${vName}\nTEL;type=CELL;type=VOICE;waid=${vPhone}:+${vPhone}\nEND:VCARD`;
                        currentSendOptions.parseVCards = true;
                        finalMediaType = 'vcard';
                    } else {
                        // Phase A-5 (C-3): attachments may only come from backend/uploads. This used to accept
                        // absolute paths and "../" (path.resolve(__dirname, url)), which let a crafted URL read
                        // and send any file on the host (.env, session files) over WhatsApp.
                        let fullPath = resolveUploadPath(attach.url); // reassigned below to the converted .ogg
                        if (!fullPath) {
                            console.warn(`[WA-PRO] Refused attachment outside uploads/: ${String(attach.url).slice(0, 200)}`);
                            continue;
                        }

                        if (!fs.existsSync(fullPath)) {
                            require('fs').appendFileSync(require('path').join(__dirname, 'debug.log'), `\n[WA-PRO] File not found: ${fullPath}\n`);
                            console.warn(`[WA-PRO] File not found: ${fullPath}, Skipping attachment.`);
                            continue;
                        }

                        // DYNAMIC FIX: Auto-detect if this is a voice note from filename or type
                        const isVoiceFile = attach.url.includes('voice-note') || attach.url.includes('voice-template') || (attach.type && attach.type.includes('audio'));
                        if (isVoiceFile && msgOptions.sendAudioAsVoice === undefined) {
                            msgOptions.sendAudioAsVoice = true;
                            currentSendOptions.sendAudioAsVoice = true;
                        }

                        // If it's a voice note, convert to OGG Opus for native PTT support
                        if (msgOptions.sendAudioAsVoice) {
                            const isAlreadyOgg = fullPath.toLowerCase().endsWith('.ogg');
                            if (!isAlreadyOgg) {
                                console.log(`[WA-PRO] Voice Note detected. Starting conversion for: ${path.basename(fullPath)}`);
                                try {
                                    const convertedPath = await convertAudioToOgg(fullPath);
                                    fullPath = convertedPath;
                                    tempFiles.push(convertedPath); // ONLY add truly generated temp file
                                    console.log('[WA-PRO] Audio conversion SUCCESS. Using OGG for PTT.');
                                } catch (convErr) {
                                    console.warn('[WA-PRO] Audio conversion FAILED. Falling back to original file:', convErr.message);
                                }
                            } else {
                                console.log(`[WA-PRO] Audio is already OGG Opus. Skipping re-encoding: ${path.basename(fullPath)}`);
                            }
                        }

                        // Create media object
                        const mediaData = fs.readFileSync(fullPath);
                        const base64Data = mediaData.toString('base64');
                        isOgg = fullPath.endsWith('.ogg');
                        const mimetype = isOgg ? 'audio/ogg; codecs=opus' : (attach.type || getMimeFromExt(attach.url) || 'application/octet-stream');

                        mediaObject = new MessageMedia(mimetype, base64Data, path.basename(fullPath));
                        finalMediaType = mimetype;

                        // Only attach text as caption to the first attachment (if it's not a PTT) OR use specific attachment caption
                        if (attach.caption) {
                            finalCaption = attach.caption;
                        } else if (i === 0 && msgText && !msgOptions.sendAudioAsVoice) {
                            // Only consume primary text as FIRST attachment's caption if NOT a voice note
                            finalCaption = msgText;
                            textConsumed = true;
                        }
                    }

                    // Let native caption check proceed (Locations will have finalCaption = null)

                    // Native caption support check for non-PTT media
                    if (finalCaption && !msgOptions.sendAudioAsVoice) {
                        currentSendOptions.caption = finalCaption;
                    } else {
                        delete currentSendOptions.caption;
                    }

                    let sentMsg = null;

                    // 1. Primary send attempt (PTT)
                    try {
                        if (currentSendOptions.sendAudioAsVoice) {
                            delete currentSendOptions.caption;
                            if (!isOgg) {
                                console.warn('[WA-PRO] Warning: Sending as voice note without OGG conversion. This may fail.');
                            }
                        }

                        console.log(`[WA-PRO] Step 1: Sending Attachment ${i + 1}/${attachments.length} (${mediaObject.mimetype || attach.type})...`);
                        sentMsg = await client.sendMessage(targetChatId, mediaObject, currentSendOptions);
                        console.log(`[WA-PRO] Step 1 SUCCESS for Attachment ${i + 1}`);
                    } catch (err1) {
                        const errStr = err1.stack || err1.message || err1.toString();
                        require('fs').appendFileSync(require('path').join(__dirname, 'debug.log'), `\n[WA-PRO] ERROR Step 1: ${errStr}\n`);
                        console.warn(`[WA-PRO] Step 1 FAILED for Attachment ${i + 1}:`, err1.message);

                        // 2. Fallback attempt without PTT options
                        try {
                            console.log(`[WA-PRO] Step 2: Plain media fallback for Attachment ${i + 1}...`);
                            await new Promise(r => setTimeout(r, 1000));
                            sentMsg = await client.sendMessage(targetChatId, mediaObject, currentSendOptions);
                            console.log(`[WA-PRO] Step 2 SUCCESS for Attachment ${i + 1}`);
                        } catch (err2) {
                            console.warn(`[WA-PRO] Step 2 FAILED for Attachment ${i + 1}:`, err2.message);

                            // 3. Final fallback as document
                            console.log(`[WA-PRO] Step 3: Document fallback for Attachment ${i + 1}...`);
                            await new Promise(r => setTimeout(r, 1000));
                            sentMsg = await client.sendMessage(targetChatId, mediaObject, { ...currentSendOptions, sendMediaAsDocument: true });
                            console.log(`[WA-PRO] Step 3 SUCCESS for Attachment ${i + 1}`);
                        }
                    }

                    if (sentMsg) {
                        anySent = true;
                        // Our own sent message: getContact() is the AUTHOR (us, not the customer) and on current WhatsApp
                        // Web it can hang for media, which left the dashboard waiting forever. The hub keeps the customer name.
                        const notifyName = null;

                        // We clone original data and adapt it so the backend saves it as an isolated message
                        const msgSpecificData = { ...data, ...attach };
                        msgSpecificData.mediaUrl = attach.url;
                        msgSpecificData.mediaType = finalMediaType;
                        msgSpecificData.text = msgOptions.sendAudioAsVoice ? null : (finalCaption || null); // Don't save caption to audio bubble if PTT
                        msgSpecificData.attachments = []; // Clear attachments so frontend DB only creates one bubble per iteration

                        // Only emit success for the FIRST attachment or if we want every attachment logged separately.
                        // Let's emit for each to ensure full delivery confirmation.
                        socket.emit('service_message_result', {
                            success: true,
                            whatsappId: serializeMsgId(sentMsg.id),
                            notifyName,
                            queueId: data.queueId, // Pass back for Outbox confirmation
                            originalData: msgSpecificData
                        });
                        console.log(`[WA-PRO] Attachment ${i + 1}/${attachments.length} SENT SUCCESSFULLY. ID: ${serializeMsgId(sentMsg.id)}`);

                        // Handle captions for voice notes (send as follow-up message since PTT doesn't support native captions)
                        if (msgOptions.sendAudioAsVoice && finalCaption) {
                            console.log(`[WA-PRO] Sending follow-up caption for voice note...`);
                            await new Promise(r => setTimeout(r, 500));
                            try {
                                const captionMsg = await client.sendMessage(targetChatId, finalCaption, sendOptions);
                                socket.emit('service_message_result', {
                                    success: true,
                                    whatsappId: serializeMsgId(captionMsg.id),
                                    notifyName,
                                    originalData: { ...data, mediaUrl: null, mediaType: null, text: finalCaption, attachments: [] }
                                });
                            } catch (capErr) {
                                console.error('[WA-PRO] Failed to send follow-up caption:', capErr.message);
                            }
                        }
                    }

                    // Add a small delay between multiple attachments to prevent rate limits
                    if (i < attachments.length - 1) {
                        await new Promise(r => setTimeout(r, 800));
                    }

                    // Production-Grade Buffer Cleanup
                    mediaObject = null;
                    if (global.gc) global.gc();
                } // end loop

                // If NO valid attachments were successfully sent, OR if the main text wasn't consumed as a caption, send it standalone
                if ((!anySent && msgText) || (msgText && !textConsumed)) {
                    console.log(`[WA-PRO] Sending standalone text (Attachments sent: ${anySent}, consumed: ${textConsumed})`);
                    
                    // Humanized Typing Simulation
                    try {
                        const chat = await client.getChatById(targetChatId);
                        await chat.sendStateTyping();
                        const delayMs = Math.min(Math.max(msgText.length * 40, 1000), 4000); // 40ms per char, max 4s
                        await new Promise(r => setTimeout(r, delayMs));
                    } catch(e) { /* ignore typing errors */ }

                    const textMsg = await client.sendMessage(targetChatId, msgText, sendOptions);
                    // Our own sent message: getContact() is the AUTHOR (us, not the customer) and on current WhatsApp
                    // Web it can hang for media, which left the dashboard waiting forever. The hub keeps the customer name.
                    const notifyName = null;
                    let safeWaId = (typeof textMsg?.id === 'string' ? textMsg.id : serializeMsgId(textMsg?.id)) || textMsg?._serialized || textMsg?.whatsappId || null;
                    if (!safeWaId && client?.pupPage) {
                        try {
                            safeWaId = await client.pupPage.evaluate((targetJid) => {
                                const chatWid = window.Store?.WidFactory?.createWid(targetJid);
                                const c = window.Store?.Chat?.get(chatWid);
                                if (c?.msgs?.length) {
                                    const last = c.msgs.last();
                                    if (last?.id?.fromMe) return last.id._serialized || last.id.$1 || (typeof last.id.toString === 'function' && last.id.toString() !== '[object Object]' ? last.id.toString() : null) || last.id.id || null;
                                }
                                return null;
                            }, targetChatId);
                        } catch (e) { }
                    }
                    if (!safeWaId) safeWaId = `WA_SENT_${Date.now()}`;
                    socket.emit('service_message_result', {
                        success: true,
                        whatsappId: safeWaId,
                        notifyName,
                        queueId: data.queueId, // Pass back for Outbox confirmation
                        originalData: { ...data, mediaUrl: null, mediaType: null, attachments: [] }
                    });
                }

                // Scheduler ACK - Emit ONCE after the entire batch (attachments + text) is done
                if (data.schedulerTracked && data.reqId) {
                    socket.emit('scheduler_msg_sent', { reqId: data.reqId });
                }

            } else {
                // No attachments, just send text
                console.log(`[WA-PRO] Sending text only...`);
                
                // Humanized Typing Simulation
                try {
                    const chat = await client.getChatById(targetChatId);
                    await chat.sendStateTyping();
                    const delayMs = Math.min(Math.max(msgText.length * 40, 1000), 4000); // 40ms per char, max 4s
                    await new Promise(r => setTimeout(r, delayMs));
                } catch(e) { /* ignore typing errors */ }

                const textMsg = await client.sendMessage(targetChatId, msgText, sendOptions);
                // Our own sent message: getContact() is the AUTHOR (us, not the customer) and on current WhatsApp
                // Web it can hang for media, which left the dashboard waiting forever. The hub keeps the customer name.
                const notifyName = null;
                let safeWaId = (typeof textMsg?.id === 'string' ? textMsg.id : serializeMsgId(textMsg?.id)) || textMsg?._serialized || textMsg?.whatsappId || null;
                if (!safeWaId && client?.pupPage) {
                    try {
                        safeWaId = await client.pupPage.evaluate((targetJid, snippet) => {
                            try {
                                const chatWid = window.Store?.WidFactory?.createWid(targetJid);
                                const c = window.Store?.Chat?.get(chatWid);
                                if (c?.msgs?.length) {
                                    const msgs = c.msgs.getModelsArray();
                                    for (let k = msgs.length - 1; k >= Math.max(0, msgs.length - 5); k--) {
                                        const m = msgs[k];
                                        if (m && m.id?.fromMe && (!snippet || (m.body && m.body.includes(snippet)))) {
                                            return m.id._serialized || m.id.$1 || (typeof m.id.toString === 'function' && m.id.toString() !== '[object Object]' ? m.id.toString() : null) || m.id.id || null;
                                        }
                                    }
                                }
                            } catch (e) {}
                            return null;
                        }, targetChatId, (msgText || '').substring(0, 20));
                    } catch (e) { }
                }
                if (!safeWaId) safeWaId = `WA_SENT_${Date.now()}`;
                socket.emit('service_message_result', {
                    success: true,
                    whatsappId: safeWaId,
                    notifyName,
                    queueId: data.queueId, // Pass back for Outbox confirmation
                    originalData: { ...data, attachments: [] }
                });
                // Scheduler ACK
                if (data.schedulerTracked && data.reqId) {
                    socket.emit('scheduler_msg_sent', { reqId: data.reqId });
                }
                console.log(`[WA-PRO] TEXT MESSAGE SENT SUCCESSFULLY. ID: ${safeWaId} Contact: ${notifyName}`);
            }

        } catch (err) {
            const errStack = err.stack || 'No Stack';
            const errMsg = err.message || 'Unknown Error';
            
            console.error('[WA-PRO] FATAL SEND ERROR:', errMsg);
            console.error('[WA-PRO] ERROR STACK:', errStack);
            console.error('[WA-PRO] TARGET:', targetChatId);

            // DYNAMIC RECOVERY: If frame is detached, the browser session is dead.
            if (errMsg.includes('detached Frame') || errMsg.includes('Session closed')) {
                console.error('[WA-PRO] ⚠️ CRITICAL: Browser session error. Triggering immediate aggressive recovery...');
                triggerAggressiveRestart("Fatal Session Error (Detached Frame)");
            }

            // SPECIFIC RECOVERY: The cryptic "t" error (Evaluation Failed)
            if (errMsg === 't' || errMsg.includes('Evaluation failed')) {
                consecutiveFatalErrors++;
                console.error(`[WA-PRO] 🚨 Protocol "t" error detected (${consecutiveFatalErrors}/3).`);
                
                if (consecutiveFatalErrors >= 3) {
                    console.error('[WA-PRO] 🆘 Persistent protocol failures. Triggering aggressive reset...');
                    consecutiveFatalErrors = 0;
                    triggerAggressiveRestart("Persistent Protocol Error (t)");
                } else {
                    // Try to pulse the state to keep it alive
                    client.getState().catch(() => {});
                }
            }

            // SPECIFIC RECOVERY: No LID for user (LID mapping failure)
            if (errMsg.includes('No LID for user')) {
                console.error(`[WA-PRO] ❌ LID RESOLUTION FAILURE for ${targetChatId}. Attempting automated recovery...`);
                
                if (targetChatId.endsWith('@c.us')) {
                    console.log(`[WA-PRO] Retrying with @lid suffix as last resort...`);
                    try {
                        const lidAlt = `${targetChatId.split('@')[0]}@lid`;
                        const recoveredMsg = await client.sendMessage(lidAlt, msgText || "(Recovery Fallback)", sendOptions);
                        
                        console.log(`[WA-PRO] ✅ Recovery successful using @lid suffix! Message ID: ${serializeMsgId(recoveredMsg.id)}`);
                        
                        // Our own sent message: getContact() is the AUTHOR (us, not the customer) and on current WhatsApp
                        // Web it can hang for media, which left the dashboard waiting forever. The hub keeps the customer name.
                        const notifyName = null;

                        // Reset counter on success (if it was a partial success)
                        consecutiveFatalErrors = 0;

                        // MUST EMIT SUCCESS so the Hub clears this from the outbox queue
                        socket.emit('service_message_result', {
                            success: true,
                            whatsappId: serializeMsgId(recoveredMsg.id),
                            notifyName,
                            queueId: data.queueId, // CRITICAL: This allows the Hub to delete it from outgoing_queue
                            originalData: { ...data, targetChatId: lidAlt } // Mark updated JID
                        });

                        return; // Exit successfully
                    } catch (e2) {
                        console.error(`[WA-PRO] ❌ Recovery retry failed for LID: ${e2.message}`);
                    }
                }
            }

            socket.emit('service_message_result', {
                success: false,
                error: errMsg,
                queueId: data.queueId, // Ensure background retries know why it failed
                originalData: data
            });
            // Scheduler ACK for error
            if (data.schedulerTracked && data.reqId) {
                socket.emit('scheduler_msg_error', { reqId: data.reqId, error: errMsg });
            }
        } finally {
            inFlightSendLocks.delete(idempotencyKey);
            recentlySentCache.set(idempotencyKey, Date.now());
            if (recentlySentCache.size > 1000) {
                const oldestKey = recentlySentCache.keys().next().value;
                recentlySentCache.delete(oldestKey);
            }

            // Cleanup temp files (ONLY temporary converted audio files, never original assets)
            tempFiles.forEach(file => {
                try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch (e) { }
            });
        }
    } catch (err) {
        console.error('[WA-PRO] Outer Send Handler Error:', err.message);
    }
};

socket.on('service_send_message', async (data) => {
    await handleSendMessage(data);
});

socket.on('service_download_media', async (data = {}) => {
    const { requestId, whatsappId } = data;
    const reply = (r) => socket.emit('service_media_result', { requestId, whatsappId, ...r });
    if (lastState.state !== 'ready' || !client?.pupPage) return reply({ ok: false, error: 'WhatsApp is not connected' });
    try {
        const media = await downloadByRef(parseMsgId(whatsappId));
        console.log(`[WA-Service] Media re-downloaded for ${parseMsgId(whatsappId).stanza} (${media.mimetype})`);
        reply({ ok: true, media: { data: media.data, mimetype: media.mimetype, filename: media.filename } });
    } catch (err) {
        console.warn(`[WA-Service] Media re-download failed for ${parseMsgId(whatsappId).stanza}: ${describeError(err)}`);
        reply({ ok: false, error: describeError(err) });
    }
});

// Older messages that exist only on the phone ("get older messages from your phone" in WhatsApp
// Web): ask the phone for them, wait up to 15 s, report. Manual and rate-limited by the hub.
socket.on('service_request_older_history', async (data = {}) => {
    const { chatId, jid = null, requestId } = data;
    const reply = (r) => socket.emit('service_older_history_result', { chatId, requestId, ...r });
    if (lastState.state !== 'ready' || !client?.pupPage) return reply({ status: 'error', reason: 'WhatsApp is not connected' });
    try {
        const target = jid || await resolveChatId(chatId);
        if (!target) return reply({ status: 'error', reason: 'Unknown chat' });
        const res = await client.pupPage.evaluate(async (targetJid) => {
            try {
                if (!window.Store?.Chat || !window.Store?.HistorySync?.sendPeerDataOperationRequest) {
                    return { status: 'unavailable', reason: 'History sync is not available in this WhatsApp Web version' };
                }
                const wid = window.Store.WidFactory.createWid(targetJid);
                const chat = window.Store.Chat.get(wid) || (await window.Store.Chat.find(wid));
                if (!chat) return { status: 'error', reason: 'Chat not found' };
                const before = chat.msgs?.length || 0;
                if (chat.endOfHistoryTransferType !== 0) {
                    return { status: 'end', before, endOfHistoryTransferType: chat.endOfHistoryTransferType };
                }
                await window.Store.HistorySync.sendPeerDataOperationRequest(3, { chatId: chat.id });
                const started = Date.now();
                while (Date.now() - started < 15000) {
                    await new Promise((r) => setTimeout(r, 1500));
                    try {
                        const mod = typeof window.require === 'function' ? window.require('WAWebChatLoadMessages') : null;
                        if (mod && typeof mod.loadEarlierMsgs === 'function') await mod.loadEarlierMsgs({ chat });
                        else await window.Store.ConversationMsgs.loadEarlierMsgs(chat, chat.msgs);
                    } catch (e) { /* retried */ }
                    if ((chat.msgs?.length || 0) > before) break;
                }
                const after = chat.msgs?.length || 0;
                return { status: after > before ? 'done' : 'pending', before, after, endOfHistoryTransferType: chat.endOfHistoryTransferType };
            } catch (e) {
                return { status: 'error', reason: (e && e.message) || String(e) };
            }
        }, target);
        console.log(`[WA-Service] Older history for ${chatId}: ${res.status} (${res.before ?? '?'} -> ${res.after ?? '?'}, endType=${res.endOfHistoryTransferType})${res.reason ? ` - ${res.reason}` : ''}`);
        reply(res);
    } catch (err) {
        reply({ status: 'error', reason: describeError(err) });
    }
});

socket.on('service_send_reaction', async (data) => {
    const { messageId, reaction } = data;
    try {
        const msg = await client.getMessageById(messageId);
        if (msg) {
            await msg.react(reaction);
            socket.emit('service_reaction_result', { success: true, messageId, reaction });
        }
    } catch (err) {
        console.error('[WA-PRO] REACTION ERROR:', err.message);

        if (err.message.includes('detached Frame')) {
            console.error('[WA-PRO] ⚠️ CRITICAL: Detached Frame detected during reaction.');
            updateState('initial');
        }

        socket.emit('service_reaction_result', { success: false, error: err.message, messageId });
    }
});



socket.on('service_sync_contacts', async (data = {}) => {
    if (lastState.state !== 'ready') {
        console.warn('[WA-Service] Sync rejected: Client not ready');
        return;
    }
    const mode = data.mode || 'all';
    const groupId = data.groupId; // Capture groupId
    console.log(`[WA-Service] Starting ${mode} contact sync...`);
    
    // Emit immediate feedback so user knows process started
    socket.emit('process_start', { 
        title: 'Contact Synchronization', 
        total: 100, // Placeholder until list is fetched
        messageText: 'Preparing synchronization engine...' 
    });
    socket.emit('process_update', { message: 'Fetching contact list from WhatsApp... ⏳', type: 'info', current: 5 });

    try {
        let contacts;
        if (mode === 'chats') {
            const chats = await client.getChats();
            // Filter out groups and retrieve contacts for each chat
            const chatContacts = await Promise.all(chats.map(async chat => {
                if (chat.isGroup || String(chat.id?._serialized || '').endsWith('@g.us')) return null;
                try {
                    return await chat.getContact();
                } catch (err) {
                    return null;
                }
            }));
            contacts = chatContacts.filter(c => c !== null);
        } else {
            contacts = await client.getContacts();
        }

        const validContacts = contacts.filter(c => (c.isMyContact || c.name || c.pushname || c.id?.user) && !c.isGroup && !String(c.id?._serialized || '').endsWith('@g.us') && (c.number || c.id?.user));

        // --- HYBRID INTELLIGENT DEDUPLICATION ---
        const contactGroups = new Map(); // Name -> Array of Contacts

        for (const c of validContacts) {
            const rawNumber = c.number || c.id?.user;
            const normalized = phoneFormatter.formatNumber(rawNumber);
            const name = c.name || c.pushname || normalized;

            if (!contactGroups.has(name)) contactGroups.set(name, []);
            contactGroups.get(name).push({
                ...c,
                normalized,
                isValid: phoneFormatter.isValidPhoneNumber(rawNumber)
            });
        }

        const uniqueContacts = new Map(); // Normalized Number -> Contact

        for (const [name, group] of contactGroups.entries()) {
            // Find valid numbers in this group
            const validOnes = group.filter(c => c.isValid);

            if (validOnes.length > 0) {
                // If we have valid numbers, ONLY keep them and ignore all invalid ones (LIDs)
                validOnes.forEach(v => {
                    uniqueContacts.set(v.normalized, v);
                });
            } else {
                // If NO valid numbers, keep the most likely one (usually the shortest/original number)
                const best = group.sort((a, b) => a.normalized.length - b.normalized.length)[0];
                if (best) {
                    // Filter out obvious timestamps/LIDs even if they are the only option
                    // (LIDs often start with 1 and are >= 13 digits)
                    if (!(best.normalized.length >= 13 && best.normalized.startsWith('1'))) {
                        uniqueContacts.set(best.normalized, best);
                    } else {
                        console.log(`[WA-Service] Discarding orphan LID: ${name} (${best.normalized})`);
                    }
                }
            }
        }

        const filteredList = Array.from(uniqueContacts.values());
        socket.emit('process_start', { title: 'Contact Synchronization', total: filteredList.length * 2 }); // Double total for Fetching + Saving phases

        const mapped = [];
        for (let i = 0; i < filteredList.length; i++) {
            const c = filteredList[i];
            const normalized = phoneFormatter.formatNumber(c.number || c.id?.user);
            const displayName = c.name || c.pushname || normalized;

            mapped.push({
                name: displayName,
                number: normalized
            });

            // Emit progress for every unique contact (Fetching Phase: 1 to N)
            socket.emit('process_update', {
                message: `Fetching: ${displayName} 🔍`,
                type: 'info',
                current: i + 1
            });
        }

        socket.emit('service_contacts_sync_result', { success: true, contacts: mapped, groupId }); // Pass groupId back
        // process_end removed here, Hub will emit it after DB sync
    } catch (err) {
        console.error('[WA-Service] Contact sync error:', err);
        socket.emit('service_contacts_sync_result', { success: false, error: err.message });
        socket.emit('process_end', { status: 'failed', message: `Sync failed: ${err.message}` });
    }
});

// --- Inbox thread index (conversation list) ---
// ALL 1:1 chats WhatsApp Web knows, newest activity first (was: the first 80 in store order).
// Only thread metadata is sent (cheap); messages load when a chat is opened. `since` (unix seconds)
// limits the result to chats with activity after that moment (delta sync).
socket.on('service_get_inbox_chats', async (data = {}) => {
    const limit = Math.min(Math.max(parseInt(data.limit, 10) || 5000, 1), 20000);
    const since = Number(data.since) > 0 ? Number(data.since) : 0;
    if (lastState.state !== 'ready') {
        socket.emit('service_inbox_chats_result', { success: false, error: 'WhatsApp service not ready', chats: [] });
        return;
    }

    try {
        console.log(`[WA-Service] 📥 Reading inbox threads from WhatsApp Web${since ? ` (changed since ${new Date(since * 1000).toISOString()})` : ''}...`);
        let rawChats = [];
        if (client?.pupPage) {
            rawChats = await client.pupPage.evaluate((maxLimit, sinceSec) => {
                try {
                    if (!window.Store?.Chat) return [];
                    const models = window.Store.Chat.getModelsArray();
                    const results = [];
                    for (const c of models) {
                        const wid = c?.id?._serialized || '';
                        // Only 1:1 chats (c.isGroup is not reliable in current WhatsApp Web; the jid suffix is)
                        if (!wid.endsWith('@c.us') && !wid.endsWith('@lid')) continue;
                        const t = Number(c.t) || 0;
                        if (sinceSec && t < sinceSec) continue;

                        let lastMsg = null;
                        const m = (c.msgs && c.msgs.length > 0) ? c.msgs.last() : null; // only if WhatsApp Web loaded it
                        if (m) {
                            lastMsg = {
                                body: m.body || (m.type !== 'chat' ? `[${m.type}]` : ''),
                                timestamp: m.t ? new Date(m.t * 1000).toISOString() : null,
                                fromMe: !!m.id?.fromMe,
                                type: m.type || 'chat',
                                hasMedia: !!m.hasMedia,
                            };
                        }

                        let phone = wid.endsWith('@c.us') ? c.id?.user : null;
                        if (wid.endsWith('@lid') && window.Store?.LidUtils) {
                            try {
                                const pn = window.Store.LidUtils.getPhoneNumber(c.id);
                                if (pn?.user) phone = pn.user;
                            } catch (e) { /* unresolved LID */ }
                        }

                        results.push({
                            jid: wid,
                            phone,
                            name: c.formattedTitle || c.name || c.contact?.name || c.contact?.pushname || null,
                            unreadCount: c.unreadCount > 0 ? c.unreadCount : 0,
                            t,
                            archived: !!c.archive,
                            pinned: !!c.pin,
                            lastMessage: lastMsg,
                        });
                    }
                    results.sort((a, b) => b.t - a.t);
                    return results.slice(0, maxLimit);
                } catch (e) {
                    return [];
                }
            }, limit, since);
        }

        const inboxChats = [];
        let unresolved = 0;
        for (const item of rawChats) {
            const pureNumber = item.phone ? phoneFormatter.formatNumber(item.phone) : null;
            if (!pureNumber || !/^\d{7,}$/.test(pureNumber)) { unresolved += 1; continue; }
            const preview = item.lastMessage
                ? (cleanBody({ body: item.lastMessage.body, hasMedia: item.lastMessage.hasMedia }) || (item.lastMessage.hasMedia ? '📎 Media' : ''))
                : null;
            inboxChats.push({
                chatId: item.jid,          // the real jid (@c.us or @lid)
                phone: pureNumber,
                name: item.name || null,
                unreadCount: item.unreadCount,
                timestamp: item.t ? new Date(item.t * 1000).toISOString() : null,
                archived: item.archived,
                pinned: item.pinned,
                lastMessage: item.lastMessage ? { ...item.lastMessage, body: preview } : null,
            });
        }

        console.log(`[WA-Service] ✅ Inbox threads: ${inboxChats.length}${unresolved ? ` (${unresolved} skipped: phone number not resolvable)` : ''}.`);
        socket.emit('service_inbox_chats_result', { success: true, chats: inboxChats, since: since || null, total: rawChats.length });
    } catch (err) {
        console.error('[WA-Service] Failed to get inbox chats:', describeError(err));
        socket.emit('service_inbox_chats_result', { success: false, error: describeError(err), chats: [] });
    }
});

socket.on('service_fetch_more_history', async (data) => {
    // 1. Wait if authenticating or connecting
    if (lastState.state === 'authenticated' || lastState.state === 'initial') {
        console.log(`[WA-Service] History request received while state is ${lastState.state}. Waiting for READY...`);
        let waitAttempts = 0;
        while (lastState.state !== 'ready' && waitAttempts < 15) {
            await new Promise(r => setTimeout(r, 500));
            waitAttempts++;
        }
    }

    // 2. Self-healing check: Even if lastState was marked error, check if client browser is actually active!
    if (lastState.state !== 'ready' && client?.pupPage) {
        try {
            const hasStore = await client.pupPage.evaluate(() => typeof window.Store !== 'undefined');
            if (hasStore) {
                console.log('[WA-Service] ⚡ Self-healing: Browser Store is active despite state. Auto-recovering state to ready.');
                lastState.state = 'ready';
            }
        } catch (e) {}
    }

    if (lastState.state !== 'ready') {
        console.warn('[WA-Service] History fetch rejected: Client not ready (State: ' + lastState.state + ')');
        socket.emit('service_history_result', { success: false, error: 'Client not ready', chatId: data.chatId });
        return;
    }

    const { chatId, rawChatId, lastMsgId, beforeTimestamp, limit = 40, jid: sourceJid = null, chatKind = 'direct' } = data;
    console.log(`[WA-Service] Fetching ${limit} messages for ${chatId}${lastMsgId ? ' before ' + lastMsgId : (beforeTimestamp ? ' before ' + beforeTimestamp : ' (latest)')}`);

    try {
        const cleanNumber = phoneFormatter.formatNumber(chatId) || String(chatId).replace(/[^\d]/g, '');
        const finalChatId = sourceJid || await resolveChatId(chatId);
        
        console.log(`[WA-Service] History resolution: raw=${chatId}, clean=${cleanNumber}, finalJid=${finalChatId}`);

        let mappedMessages = [];
        let browserResult = null;

        if (client?.pupPage) {
            browserResult = await client.pupPage.evaluate(async (targetJid, phoneNum, reqBeforeId, reqBeforeTimestamp, reqLimit) => {
                try {
                    if (!window.Store?.Chat) return { success: false, reason: 'Store not ready' };

                    // 1. Locate Chat across all candidate identifiers
                    let c = null;
                    const candidates = [
                        targetJid,
                        phoneNum ? `${phoneNum}@c.us` : null
                    ].filter(Boolean);

                    for (const cand of candidates) {
                        try {
                            const wid = window.Store.WidFactory.createWid(cand);
                            c = window.Store.Chat.get(wid);
                            if (c) break;
                            if (window.Store.LidUtils && !cand.endsWith('@lid')) {
                                const alt = window.Store.LidUtils.getCurrentLid(wid);
                                if (alt) {
                                    c = window.Store.Chat.get(alt);
                                    if (c) break;
                                }
                            }
                        } catch (e) {}
                    }

                    // Scan models array if still not found
                    if (!c && window.Store?.Chat?.getModelsArray) {
                        const models = window.Store.Chat.getModelsArray();
                        c = models.find(m => {
                            if (!m || m.isGroup) return false;
                            const widStr = m.id?._serialized || (typeof m.id?.toString === 'function' ? m.id.toString() : '');
                            if (widStr === targetJid) return true;
                            const u = m.id?.user;
                            if (u && (u === phoneNum || targetJid.includes(u))) return true;
                            if (widStr.endsWith('@lid') && window.Store?.LidUtils) {
                                try {
                                    const pn = window.Store.LidUtils.getPhoneNumber(m.id);
                                    if (pn?.user && (pn.user === phoneNum || targetJid.includes(pn.user))) return true;
                                } catch (e) {}
                            }
                            return false;
                        });
                    }

                    // As a last resort, try findOrCreateLatestChat
                    if (!c && window.Store.FindOrCreateChat) {
                        try {
                            const wid = window.Store.WidFactory.createWid(targetJid);
                            c = (await window.Store.FindOrCreateChat.findOrCreateLatestChat(wid))?.chat;
                        } catch (e) {}
                    }

                    // Helper to serialize message ID consistently
                    const getSerializedId = (m) => {
                        if (!m) return null;
                        if (typeof m.id?.toString === 'function') {
                            const s = m.id.toString();
                            if (s && s !== '[object Object]') return s;
                        }
                        if (m.id?._serialized) return m.id._serialized;
                        if (m.id?.remote && m.id?.id) {
                            const fromMe = !!m.id.fromMe;
                            const rem = m.id.remote._serialized || (typeof m.id.remote.toString === 'function' ? m.id.remote.toString() : m.id.remote);
                            return `${fromMe}_${rem}_${m.id.id}`;
                        }
                        return m.id?.id || null;
                    };

                    const IGNORED_TYPES = new Set([
                        'e2e_notification',
                        'protocol',
                        'reaction',
                        'ciphertext',
                        'call_log',
                        'gp2',
                        'broadcast_notification',
                        'notification_template'
                    ]);

                    const isValidMessage = (m) => {
                        if (!m || m.isNotification) return false;
                        if (m.type && IGNORED_TYPES.has(m.type)) return false;
                        return true;
                    };

                    // Compute target timestamp in seconds (if provided)
                    let targetSec = null;
                    if (reqBeforeTimestamp) {
                        targetSec = typeof reqBeforeTimestamp === 'number'
                            ? (reqBeforeTimestamp > 1e11 ? Math.floor(reqBeforeTimestamp / 1000) : reqBeforeTimestamp)
                            : Math.floor(new Date(reqBeforeTimestamp).getTime() / 1000);
                        if (isNaN(targetSec)) targetSec = null;
                    }

                    const findAnchorIndex = (list) => {
                        if (!reqBeforeId && targetSec === null) return -1;
                        if (reqBeforeId) {
                            const stanza = String(reqBeforeId).includes('_') ? String(reqBeforeId).split('_').pop() : String(reqBeforeId);
                            const idx = list.findIndex(m => {
                                const sId = getSerializedId(m);
                                return sId === reqBeforeId || m.id?.id === reqBeforeId || m.id?.id === stanza || (sId && sId.includes(stanza));
                            });
                            if (idx !== -1) return idx;
                        }
                        if (targetSec !== null) {
                            const idx = list.findIndex(m => (m.t || 0) >= targetSec);
                            if (idx !== -1) return idx;
                        }
                        return -1;
                    };

                    const loadErrors = []; // reported in the debug meta (a failure is not 'end of chat')
                    // 2. Open chat bottom to trigger lazy load in WhatsApp Web if not loaded
                    if (c && window.Store.Cmd?.openChatBottom) {
                        try {
                            await window.Store.Cmd.openChatBottom({ chat: c });
                            await new Promise(r => setTimeout(r, 600));
                        } catch (e) {}
                    }

                    // 3. Robust Adaptive Historical Loading via WhatsApp Web Stores
                    if (c) {
                        const loadEarlier = async (chat) => {
                            try {
                                // Current WhatsApp Web (whatsapp-web.js v1.34.8 uses this)
                                const mod = typeof window.require === 'function' ? window.require('WAWebChatLoadMessages') : null;
                                if (mod && typeof mod.loadEarlierMsgs === 'function') {
                                    const res = await mod.loadEarlierMsgs({ chat });
                                    if (Array.isArray(res)) return res.length;
                                    if (res && Array.isArray(res.msgs)) return res.msgs.length;
                                    return 0;
                                }
                            } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                            try {
                                if (window.Store.ConversationMsgs?.loadEarlierMsgs) {
                                    // Official whatsapp-web.js signature: (chat, chat.msgs)
                                    const res = await window.Store.ConversationMsgs.loadEarlierMsgs(chat, chat.msgs);
                                    if (Array.isArray(res)) return res.length;
                                    if (res && Array.isArray(res.msgs)) return res.msgs.length;
                                    if (res && typeof res === 'object') return 1;
                                }
                            } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                            try {
                                if (typeof chat.loadEarlierMsgs === 'function') {
                                    const res = await chat.loadEarlierMsgs();
                                    if (Array.isArray(res)) return res.length;
                                    if (res && Array.isArray(res.msgs)) return res.msgs.length;
                                    return 1;
                                }
                            } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                            try {
                                if (window.Store.ConversationMsgs?.loadEarlierMsgs) {
                                    const res = await window.Store.ConversationMsgs.loadEarlierMsgs({ chat });
                                    if (Array.isArray(res)) return res.length;
                                    if (res && Array.isArray(res.msgs)) return res.msgs.length;
                                }
                            } catch (e) { loadErrors.push(String((e && e.message) || e)); }
                            return 0;
                        };

                        const shouldLoadMore = () => {
                            const rawList = c.msgs?.getModelsArray ? c.msgs.getModelsArray() : (Array.isArray(c.msgs) ? c.msgs : []);
                            const filteredList = rawList.filter(isValidMessage);
                            filteredList.sort((a, b) => (a.t || 0) - (b.t || 0));

                            if (reqBeforeId || targetSec !== null) {
                                const anchorIdx = findAnchorIndex(filteredList);
                                if (anchorIdx === -1) {
                                    // Anchor not in memory yet (older than memory); need to load earlier
                                    return true;
                                }
                                // Anchor found; need to load until we have enough messages before anchor
                                return anchorIdx < reqLimit;
                            }

                            // No anchor: load until we have sufficient messages in memory
                            return filteredList.length < reqLimit;
                        };

                        let attempts = 0;
                        const maxAttempts = (reqBeforeId || targetSec !== null) ? 12 : 6;
                        let consecutiveZero = 0;

                        while (attempts < maxAttempts && shouldLoadMore()) {
                            attempts++;
                            const loaded = await loadEarlier(c);
                            if (loaded === 0) {
                                consecutiveZero++;
                                if (consecutiveZero >= 4) break; // Reached beginning of chat on WA
                            } else {
                                consecutiveZero = 0;
                            }
                            await new Promise(r => setTimeout(r, 250));
                        }
                    }

                    // 4. Gather messages from c.msgs and Store.Msg cache
                    const msgMap = new Map();

                    // Ingest c.msgs
                    if (c && c.msgs) {
                        const list = c.msgs.getModelsArray ? c.msgs.getModelsArray() : (Array.isArray(c.msgs) ? c.msgs : []);
                        for (const m of list) {
                            if (!isValidMessage(m)) continue;
                            const sId = getSerializedId(m);
                            if (sId) msgMap.set(sId, m);
                        }
                    }

                    // Ingest matching Store.Msg
                    if (window.Store.Msg?.getModelsArray) {
                        const allStoreMsgs = window.Store.Msg.getModelsArray();
                        const chatJidStr = c?.id?._serialized || (typeof c?.id?.toString === 'function' ? c.id.toString() : '');
                        for (const m of allStoreMsgs) {
                            if (!isValidMessage(m) || !m.id) continue;
                            const rem = m.id.remote?._serialized || (typeof m.id.remote?.toString === 'function' ? m.id.remote.toString() : m.id.remote) || '';
                            const remUser = m.id.remote?.user || '';
                            if (
                                (chatJidStr && rem === chatJidStr) ||
                                (remUser && (remUser === phoneNum || targetJid.includes(remUser))) ||
                                (phoneNum && rem.includes(phoneNum))
                            ) {
                                const sId = getSerializedId(m);
                                if (sId && !msgMap.has(sId)) {
                                    msgMap.set(sId, m);
                                }
                            }
                        }
                    }

                    let msgs = Array.from(msgMap.values());
                    // Sort ASC chronologically by timestamp
                    msgs.sort((a, b) => (a.t || 0) - (b.t || 0));

                    // Filter before anchor if scrolling up
                    if (reqBeforeId || targetSec !== null) {
                        const anchorIdx = findAnchorIndex(msgs);
                        if (anchorIdx > 0) {
                            msgs = msgs.slice(0, anchorIdx);
                        } else if (anchorIdx === 0) {
                            // Anchor is the earliest message in chat
                            msgs = [];
                        } else if (targetSec !== null) {
                            msgs = msgs.filter(m => (m.t || 0) < targetSec);
                        }
                    }

                    if (msgs.length > reqLimit) {
                        msgs = msgs.slice(msgs.length - reqLimit);
                    }

                    const results = [];
                    for (const m of msgs) {
                        let status = 'sent';
                        if (m.ack === -1) status = 'failed';
                        else if (m.ack === 1) status = 'sent';
                        else if (m.ack === 2) status = 'delivered';
                        else if (m.ack >= 3) status = 'read';
                        if (!m.id?.fromMe) status = 'read';

                        const sId = getSerializedId(m);

                        // Comprehensive text extraction: covers chat, captions, and fallback labels
                        let text = m.body || m.caption || m.text || '';
                        if (typeof text !== 'string') text = String(text || '');
                        text = text.trim();

                        const mType = m.type || (m.hasMedia ? 'media' : 'chat');
                        if (!text) {
                            switch (mType) {
                                case 'image':
                                    text = '📷 Photo';
                                    break;
                                case 'video':
                                    text = '🎥 Video';
                                    break;
                                case 'audio':
                                case 'ptt':
                                    text = '🎵 Voice message';
                                    break;
                                case 'document':
                                    text = m.filename ? `📄 ${m.filename}` : '📄 Document';
                                    break;
                                case 'sticker':
                                    text = '🏷️ Sticker';
                                    break;
                                case 'location':
                                    text = '📍 Location';
                                    break;
                                case 'vcard':
                                case 'multi_vcard':
                                    text = m.vcardFormattedName ? `👤 Contact: ${m.vcardFormattedName}` : '👤 Contact';
                                    break;
                                default:
                                    break;
                            }
                        }

                        // Strictly reject empty phantom bubbles
                        if (!text && !m.hasMedia) {
                            continue;
                        }

                        results.push({
                            whatsappId: sId,
                            from: m.id?.fromMe ? 'me' : phoneNum,
                            to: m.id?.fromMe ? phoneNum : 'me',
                            text: text || '💬 Message',
                            timestamp: m.t || Math.floor(Date.now() / 1000),
                            fromMe: !!m.id?.fromMe,
                            type: m.id?.fromMe ? 'sent' : 'received',
                            status,
                            ack: m.ack !== undefined ? m.ack : (m.id?.fromMe ? (status === 'read' ? 3 : (status === 'delivered' ? 2 : 1)) : 3),
                            hasMedia: !!m.hasMedia,
                            mediaType: m.mimetype || null,
                            filename: m.filename || null,
                            authorJid: m.author?._serialized || m.id?.participant?._serialized || null,
                            authorName: m.notifyName || m.senderObj?.pushname || null
                        });
                    }

                    const debugMeta = {
                        cFound: !!c,
                        cId: c?.id?._serialized,
                        cMsgsCount: c?.msgs?.length,
                        // 0 = the phone has older messages that WhatsApp Web has not received yet
                        endOfHistoryTransferType: c?.endOfHistoryTransferType,
                        loadErrors: loadErrors.slice(0, 3),
                        returnedCount: results.length
                    };

                    return { success: true, messages: results, debug: debugMeta };
                } catch (err) {
                    return { success: false, reason: err.message || String(err) };
                }
            }, finalChatId, cleanNumber, lastMsgId, beforeTimestamp, limit);

            if (browserResult?.debug) {
                console.log('[WA-Service] 🔬 Store Debug Meta:', JSON.stringify(browserResult.debug));
                if (browserResult.debug.loadErrors && browserResult.debug.loadErrors.length) {
                    console.warn(`[WA-Service] Loading earlier messages failed: ${browserResult.debug.loadErrors.join(' | ')}`);
                }
            }

            if (browserResult?.success && Array.isArray(browserResult.messages)) {
                console.log(`[WA-Service] ✅ Successfully fetched ${browserResult.messages.length} messages directly from WhatsApp Web`);
                mappedMessages = browserResult.messages;
                // Group history: resolve who wrote each message (LID -> phone) once per author
                if (chatKind === 'group') {
                    const authors = new Map();
                    for (const m of mappedMessages) {
                        if (!m.authorJid || authors.has(m.authorJid)) continue;
                        authors.set(m.authorJid, await resolveRealPhoneNumber(m.authorJid).catch(() => null));
                    }
                    mappedMessages = mappedMessages.map((m) => ({ ...m, authorNumber: m.authorJid ? authors.get(m.authorJid) : null }));
                }
            } else {
                console.warn(`[WA-Service] WhatsApp Web store query returned 0 messages. Reason: ${browserResult?.reason || 'none'}`);
            }
        }

        console.log(`[WA-Service] Emitting ${mappedMessages.length} messages for chat ${chatId}`);

        socket.emit('service_history_result', {
            success: true,
            chatKind,
            hasOlderOnPhone: browserResult?.debug?.endOfHistoryTransferType === 0,
            chatId,
            rawChatId: rawChatId || chatId,
            messages: mappedMessages,
            debug: browserResult?.debug
        });

        flushQueue();
    } catch (err) {
        console.error('[WA-Service] History fetch error:', err);
        socket.emit('service_history_result', { success: false, error: err.message, chatId });
    }
});

socket.on('service_direct_inspect_chat', async (data) => {
    if (!client?.pupPage) {
        socket.emit('service_direct_inspect_chat_result', { error: 'No pupPage' });
        return;
    }
    const { targetNumber } = data;
    try {
        const info = await client.pupPage.evaluate(async (num) => {
            const clean = num.replace(/\D/g, '');
            const chats = window.Store.Chat?.getModelsArray ? window.Store.Chat.getModelsArray() : [];
            const matches = chats.filter(c => {
                const sId = c.id?._serialized || '';
                const u = c.id?.user || '';
                return sId.includes(clean) || u.includes(clean);
            }).map(c => ({
                id: c.id?._serialized,
                name: c.name || c.formattedTitle,
                msgsCount: c.msgs?.length,
                unreadCount: c.unreadCount
            }));

            let lidMatch = null;
            if (window.Store.LidUtils) {
                for (const c of chats) {
                    if (c.id?._serialized?.endsWith('@lid')) {
                        try {
                            const pn = window.Store.LidUtils.getPhoneNumber(c.id);
                            if (pn?.user?.includes(clean)) {
                                lidMatch = {
                                    id: c.id._serialized,
                                    pn: pn.user,
                                    msgsCount: c.msgs?.length
                                };
                                break;
                            }
                        } catch (e) {}
                    }
                }
            }

            let foundChat = null;
            for (const c of chats) {
                const sId = c.id?._serialized || '';
                if (sId.includes(clean) || (lidMatch && sId === lidMatch.id)) {
                    foundChat = c;
                    break;
                }
            }

            let msgsDetails = [];
            let loadResults = [];
            if (foundChat) {
                // Open chat bottom to wake up lazy loader
                if (window.Store.Cmd?.openChatBottom) {
                    try { await window.Store.Cmd.openChatBottom({ chat: foundChat }); } catch (e) {}
                    await new Promise(r => setTimeout(r, 300));
                }

                for (let i = 0; i < 8; i++) {
                    let loaded = null;
                    try {
                        if (window.Store.ConversationMsgs?.loadEarlierMsgs) {
                            loaded = await window.Store.ConversationMsgs.loadEarlierMsgs(foundChat, foundChat.msgs);
                        } else if (typeof foundChat.loadEarlierMsgs === 'function') {
                            loaded = await foundChat.loadEarlierMsgs();
                        }
                    } catch (err) {
                        loaded = { err: err.message };
                    }
                    const count = Array.isArray(loaded) ? loaded.length : (loaded?.msgs?.length || 0);
                    loadResults.push({ attempt: i + 1, loadedCount: count, totalMsgs: foundChat.msgs?.length });
                    if (count === 0 && i >= 2) break;
                    await new Promise(r => setTimeout(r, 200));
                }

                const rawMsgs = foundChat.msgs?.getModelsArray ? foundChat.msgs.getModelsArray() : (Array.isArray(foundChat.msgs) ? foundChat.msgs : []);
                msgsDetails = rawMsgs.map(m => ({
                    id: m.id?._serialized || m.id?.id,
                    fromMe: !!m.id?.fromMe,
                    text: m.body || m.caption || m.text || '',
                    body: m.body,
                    caption: m.caption,
                    type: m.type,
                    t: m.t,
                    iso: m.t ? new Date(m.t * 1000).toISOString() : null,
                    ack: m.ack,
                    hasMedia: !!m.hasMedia,
                    isRevoked: !!m.isRevoked,
                    mimetype: m.mimetype,
                    subtype: m.subtype,
                    isNotification: !!m.isNotification
                }));
            }

            // Check all messages in Store.Msg
            const allStoreMsgs = window.Store.Msg?.getModelsArray ? window.Store.Msg.getModelsArray() : [];
            const matchingStoreMsgs = allStoreMsgs.filter(m => {
                const rem = m.id?.remote?._serialized || (typeof m.id?.remote?.toString === 'function' ? m.id.remote.toString() : m.id?.remote) || '';
                return rem.includes(clean) || (foundChat && rem === foundChat.id?._serialized);
            }).map(m => ({
                id: m.id?._serialized,
                t: m.t,
                iso: m.t ? new Date(m.t * 1000).toISOString() : null,
                body: (m.body || m.caption || m.text || '').substring(0, 50),
                fromMe: !!m.id?.fromMe
            }));

            // Also check IndexedDB for messages matching this remote
            let idbMsgs = [];
            try {
                if (window.indexedDB) {
                    const dbReq = await new Promise((res, rej) => {
                        const req = indexedDB.open('model-storage');
                        req.onsuccess = () => res(req.result);
                        req.onerror = () => res(null);
                    });
                    if (dbReq && dbReq.objectStoreNames.contains('message')) {
                        idbMsgs = await new Promise((res) => {
                            try {
                                const tx = dbReq.transaction('message', 'readonly');
                                const store = tx.objectStore('message');
                                const getAllReq = store.getAll();
                                getAllReq.onsuccess = () => {
                                    const all = getAllReq.result || [];
                                    const filtered = all.filter(item => {
                                        const r = item.remote || item.id?.remote || '';
                                        return String(r).includes(clean) || (foundChat && String(r) === foundChat.id?._serialized);
                                    }).map(item => ({
                                        id: item.id?._serialized || item.id,
                                        t: item.t,
                                        iso: item.t ? new Date(item.t * 1000).toISOString() : null,
                                        body: (item.body || item.caption || item.text || '').substring(0, 50),
                                        fromMe: !!(item.fromMe || item.id?.fromMe)
                                    }));
                                    res(filtered);
                                };
                                getAllReq.onerror = () => res([]);
                            } catch (e) {
                                res([]);
                            }
                        });
                    }
                }
            } catch (e) {}

            return {
                clean,
                allMatches: matches,
                lidMatch,
                foundChatId: foundChat?.id?._serialized,
                loadResults,
                totalMsgsInWA: msgsDetails.length,
                messages: msgsDetails,
                storeMsgsMatching: matchingStoreMsgs,
                indexedDbMsgs: idbMsgs
            };
        }, targetNumber);

        socket.emit('service_direct_inspect_chat_result', info);
    } catch (e) {
        socket.emit('service_direct_inspect_chat_result', { error: e.message });
    }
});

socket.on('service_check_registration', async (data) => {
    if (lastState.state !== 'ready') return;
    try {
        const registered = await client.isRegisteredUser(data.chatId);
        socket.emit('service_registration_result', { chatId: data.chatId, registered });
    } catch (err) {
        socket.emit('service_registration_result', { chatId: data.chatId, registered: false });
    }
});

socket.on('service_delete_message', async (data = {}) => {
    const { whatsappId } = data;
    if (lastState.state !== 'ready') {
        socket.emit('service_delete_result', { success: false, error: 'WhatsApp is not connected.', whatsappId });
        return;
    }
    console.log(`[WA-Service] Request to delete message: ${whatsappId}`);

    try {
        // Page-side lookup by our full id / stanza id: msg.delete() in whatsapp-web.js 1.34.6 passes
        // msg.id._serialized, which current WhatsApp Web no longer provides. Only "for everyone"
        // counts: if WhatsApp no longer allows it (time limit, someone else's message) we say so
        // instead of silently deleting it on this device only.
        const r = parseMsgId(whatsappId);
        const res = await client.pupPage.evaluate(async (ref) => {
            try {
                const { Msg, Chat } = window.require('WAWebCollections');
                let m = null;
                if (ref.serialized) { try { m = Msg.get(ref.serialized); } catch (e) { /* fall through */ } }
                if (!m && ref.stanza) {
                    try {
                        const chat = ref.remote ? Chat.get(window.require('WAWebWidFactory').createWid(ref.remote)) : null;
                        const list = chat && chat.msgs ? chat.msgs.getModelsArray() : [];
                        m = list.find((x) => x && x.id && x.id.id === ref.stanza && !!x.id.fromMe === ref.fromMe) || null;
                    } catch (e) { /* fall through */ }
                    if (!m) m = Msg.getModelsArray().find((x) => x && x.id && x.id.id === ref.stanza && !!x.id.fromMe === ref.fromMe) || null;
                }
                if (!m && ref.serialized) {
                    try { m = (await Msg.getMessagesById([ref.serialized]))?.messages?.[0] || null; } catch (e) { /* not found */ }
                }
                if (!m) return { ok: false, error: 'Message not found in WhatsApp Web' };
                const chat = Chat.get(m.id.remote) || (await window.Store.Chat.find(m.id.remote));
                const checks = window.Store.MsgActionChecks;
                const canRevoke = checks.canSenderRevokeMsg(m) || checks.canAdminRevokeMsg(m);
                if (!canRevoke) return { ok: false, error: 'WhatsApp no longer allows deleting this message for everyone (time limit passed or not your message).' };
                await window.Store.Cmd.sendRevokeMsgs(chat, { list: [m], type: 'message' }, { clearMedia: true });
                return { ok: true };
            } catch (e) {
                return { ok: false, error: (e && (e.message || e.name)) || String(e) };
            }
        }, r);
        if (res && res.ok) {
            console.log(`[WA-Service] Message deleted for everyone: ${whatsappId}`);
            socket.emit('service_delete_result', { success: true, whatsappId });
        } else {
            console.warn(`[WA-Service] Message not deleted (${whatsappId}): ${res && res.error}`);
            socket.emit('service_delete_result', { success: false, error: (res && res.error) || 'Delete failed', whatsappId });
        }
    } catch (err) {
        console.error(`[WA-Service] Error deleting message ${whatsappId}:`, err.message);
        socket.emit('service_delete_result', { success: false, error: err.message, whatsappId });
    }
});

// Delay startup by 3 seconds to ensure Hub/Server is fully initialized
console.log('[WA-Service] Waiting 3s for Hub initialization...');
setTimeout(() => {
    robustInitialize().catch(err => console.error('[WA-Service] TOP-LEVEL Init error:', err));
}, 3000);
