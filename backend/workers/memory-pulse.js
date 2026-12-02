'use strict';
// Memory pulse: forced GC every 30 minutes when node runs with --expose-gc.
// Moved out of server.js unchanged (Phase B-5.2). Started by workers/index.js (never under NODE_ENV=test).

const start = () => {
    // PRODUCTION-GRADE: Proactive Memory Management Pulse
    setInterval(() => {
        if (global.gc) {
            const startMem = Math.round(process.memoryUsage().rss / 1024 / 1024);
            global.gc();
            const endMem = Math.round(process.memoryUsage().rss / 1024 / 1024);
            console.log(`[Pulse] 🧠 RAM Cleared: ${startMem}MB -> ${endMem}MB`);
        }
    }, 1000 * 60 * 30); // Every 30 minutes
};

module.exports = { start };
