const MEM_THRESHOLD_MB = 800; // Limit for individual node processes
const CHECK_INTERVAL_MS = 60000; // 1 minute

console.log('🚀 [Resource-Watchdog] Active. Monitoring system pulse...');

// No browser or lock-file cleanup here (removed 2026-12-17). Once an hour it closed WhatsApp's own Chrome: the only
// check was the age of DevToolsActivePort, which Chrome writes once at start, so a healthy session looked dead.
// Leftover browsers and locks are cleaned by the worker itself before it starts Chrome (whatsapp-service.js).

const monitorMemory = () => {
    // This is a simple version. In a real smart system, we'd use 'tree-kill' or 'pstree'
    // For now, we'll just log and rely on the services' internal GC if we enable --expose-gc
    const usage = process.memoryUsage();
    const rss = Math.round(usage.rss / 1024 / 1024);
    
    if (rss > MEM_THRESHOLD_MB) {
        console.warn(`⚠️ [Watchdog] High Memory Detected: ${rss}MB. Requesting Global GC...`);
        if (global.gc) {
            global.gc();
        }
    }
};

// Periodic tasks
setInterval(monitorMemory, CHECK_INTERVAL_MS);

process.on('SIGINT', () => process.exit());
process.on('SIGTERM', () => process.exit());
