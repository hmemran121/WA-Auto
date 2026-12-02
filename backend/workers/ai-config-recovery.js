'use strict';
// AI config recovery: re-enables limit_exceeded / error AI configs every 30 minutes.
// Moved out of server.js unchanged (Phase B-5.2). Started by workers/index.js (never under NODE_ENV=test).

const start = ({ db }) => {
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

    startAIConfigRecoveryWorker();
};

module.exports = { start };
