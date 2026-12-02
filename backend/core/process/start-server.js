/**
 * Starts the hub outside tests: nodemon / SIGINT port release, listen with EADDRINUSE retries, then the
 * scheduler, crawler, campaign recovery and the daily media cleanup. Moved out of server.js (B-5.4).
 */
'use strict';

module.exports = function startHubServer(ctx) {
    const { PORT, campaignService, db, ensurePortAvailable, fs, initScheduler, io, resolveUploadPath, server } = ctx;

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
                    require('../../crawler-service').start();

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
                            const dbRef = require('../../db');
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
};
