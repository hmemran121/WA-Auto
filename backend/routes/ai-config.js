/**
 * AI provider keys and failover configuration.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { Server, aiService, db, execSync, vectorService, } = ctx;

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
    return { PORT, ensurePortAvailable };
};
