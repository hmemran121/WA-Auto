/**
 * AI provider keys and failover configuration.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

module.exports = function register(app, ctx) {
    const { Server, aiService, db, execSync, vectorService, } = ctx;

    // --- AI key pool (owner only: ai.config) -------------------------------------------------
    // Keys from several providers; the hub uses one until its quota ends, rests it and moves on to the next
    // (core/ai/pool.js). The full api_key never leaves the server: lists show "abcd••••wxyz".
    const { PROVIDERS, CAPABILITIES, maskKey } = require('../core/ai/providers');
    const aiPool = require('../core/ai/pool');
    const aiConfigs = require('../core/repositories/ai-configs');
    const settingsRepo = require('../core/repositories/settings');

    const publicConfig = (c) => {
        const now = Date.now();
        const restingUntil = c.cooldown_until && new Date(c.cooldown_until).getTime() > now ? c.cooldown_until : null;
        return {
            id: c.id, name: c.name, provider: c.provider, model: c.model, base_url: c.base_url,
            capabilities: c.capabilities || ['text'], priority: c.priority, is_primary: c.is_primary,
            status: c.status, state: c.status !== 'active' ? 'disabled' : restingUntil ? 'resting' : 'ready',
            resting_until: restingUntil, last_error: c.last_error, last_used_at: c.last_used_at, last_ok_at: c.last_ok_at,
            usage_count: c.usage_count, success_count: c.success_count, failure_count: c.failure_count,
            api_key_masked: maskKey(c.api_key), created_at: c.created_at,
        };
    };
    /** Known capabilities only; null when none is left (the caller then uses the provider's defaults). */
    const cleanCaps = (caps) => {
        const list = Array.isArray(caps) ? [...new Set(caps.filter((x) => CAPABILITIES.includes(x)))] : [];
        return list.length ? list : null;
    };
    const fail = (res, err, status = 500) => res.status(status).json({ success: false, error: err.message || String(err) });

    /**
     * One key per field. Several keys pasted together (comma / space / newline between them) used to be stored
     * as one long "key" that Google rejected as invalid. Google AI Studio keys look like AIza + 35 characters.
     * Resolves an error message, or null when the key is acceptable.
     */
    const keyProblem = (apiKey, provider) => {
        if (/[\s,;]/.test(apiKey)) return 'একটা ঘরে একাধিক key দেওয়া যাবে না (কমা বা space পাওয়া গেছে)। প্রতিটা key আলাদা লাইনে দিন।';
        if (provider === 'google' && !/^AIza[0-9A-Za-z_-]{35}$/.test(apiKey)) {
            return 'এটা Google AI Studio-র key-এর মতো দেখাচ্ছে না (AIza দিয়ে শুরু, মোট ৩৯ অক্ষর)। key-টা পুরোটা কপি হয়েছে কিনা দেখুন।';
        }
        return null;
    };

    app.get('/api/ai-brain/configs', async (req, res) => {
        try {
            const configs = (await aiConfigs.getAIConfigs()).map(publicConfig);
            const mode = (await settingsRepo.getSetting('ai_rotation_mode')) === 'round_robin' ? 'round_robin' : 'failover';
            res.json({ success: true, configs, env: aiPool.envStatus(), rotation_mode: mode });
        } catch (err) { fail(res, err); }
    });

    app.get('/api/ai-brain/configs/providers', (req, res) => {
        res.json({ success: true, providers: Object.entries(PROVIDERS).map(([id, p]) => ({ id, ...p })), capabilities: CAPABILITIES });
    });

    app.post('/api/ai-brain/configs', async (req, res) => {
        try {
            const body = req.body || {};
            const provider = PROVIDERS[body.provider] ? body.provider : 'google';
            const preset = PROVIDERS[provider];
            const apiKey = String(body.api_key || '').trim();
            if (!apiKey) return fail(res, new Error('API key is required'), 400);
            const problem = keyProblem(apiKey, provider);
            if (problem) return fail(res, new Error(problem), 400);
            const baseUrl = String(body.base_url || preset.baseUrl || '').trim() || null;
            if (preset.kind === 'openai' && !baseUrl) return fail(res, new Error('An API address (base URL) is required for this provider'), 400);
            const result = await aiConfigs.addAIConfig({
                name: String(body.name || '').trim() || `${preset.label} ${maskKey(apiKey)}`,
                provider, api_key: apiKey,
                model: String(body.model || preset.defaultModel || '').trim(),
                base_url: preset.kind === 'google' ? null : baseUrl,
                capabilities: cleanCaps(body.capabilities) || preset.capabilities,
                priority: Number.isFinite(Number(body.priority)) ? Number(body.priority) : 100,
                is_primary: !!body.is_primary,
            });
            res.json({ success: true, id: result.id });
        } catch (err) { fail(res, err); }
    });

    app.put('/api/ai-brain/configs/rotation', async (req, res) => {
        try {
            const mode = req.body && req.body.mode === 'round_robin' ? 'round_robin' : 'failover';
            await settingsRepo.setSetting('ai_rotation_mode', mode);
            res.json({ success: true, rotation_mode: mode });
        } catch (err) { fail(res, err); }
    });

    app.put('/api/ai-brain/configs/reorder', async (req, res) => {
        try {
            const ids = Array.isArray(req.body && req.body.ids) ? req.body.ids.map(Number).filter(Number.isInteger) : [];
            await aiConfigs.reorderAIConfigs(ids);
            res.json({ success: true });
        } catch (err) { fail(res, err); }
    });

    app.put('/api/ai-brain/configs/:id', async (req, res) => {
        try {
            const body = { ...(req.body || {}) };
            if (body.capabilities !== undefined) body.capabilities = cleanCaps(body.capabilities) || ['text'];
            if (body.api_key !== undefined && body.api_key !== null && String(body.api_key).trim() && !String(body.api_key).includes('•')) {
                body.api_key = String(body.api_key).trim();
                const current = await aiConfigs.getAIConfigById(req.params.id);
                const problem = keyProblem(body.api_key, body.provider || (current && current.provider) || 'google');
                if (problem) return fail(res, new Error(problem), 400);
            }
            await aiConfigs.updateAIConfig(req.params.id, body);
            res.json({ success: true });
        } catch (err) { fail(res, err); }
    });

    app.delete('/api/ai-brain/configs/:id', async (req, res) => {
        try {
            await aiConfigs.deleteAIConfig(req.params.id);
            res.json({ success: true });
        } catch (err) { fail(res, err); }
    });

    /** One tiny call through this key only ("text" or "image"). */
    app.post('/api/ai-brain/configs/:id/test', async (req, res) => {
        try {
            const config = await aiConfigs.getAIConfigById(req.params.id);
            if (!config) return fail(res, new Error('Key not found'), 404);
            const kind = req.body && req.body.kind === 'image' ? 'image' : 'text';
            res.json({ success: true, kind, ...(await aiPool.testConfig(config, kind)) });
        } catch (err) { fail(res, err); }
    });

    /** Active again now: no rest, no error. */
    app.post('/api/ai-brain/configs/:id/reset', async (req, res) => {
        try {
            const out = await aiConfigs.resetAIConfig(req.params.id);
            res.json({ success: true, changes: out.changes });
        } catch (err) { fail(res, err); }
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

    // --- AI usage: every call with its key / model / tokens, failed calls included (ai.brain) -------------
    const aiUsage = require('../core/repositories/ai-usage');

    /** Totals and breakdowns (by task, key, day, today's model counts) for ?days=1|7|30. */
    app.get('/api/ai-brain/usage', async (req, res) => {
        try {
            res.json({ success: true, ...(await aiUsage.getUsageSummary({ days: req.query.days })) });
        } catch (err) { res.status(500).json({ success: false, error: err.message }); }
    });

    /** Recent calls with ?purpose= &status=ok|error &key= &days= &limit= &offset=. */
    app.get('/api/ai-brain/usage/calls', async (req, res) => {
        try {
            const { purpose, status, key, days, limit, offset } = req.query;
            res.json({ success: true, ...(await aiUsage.getRecentCalls({ purpose, status, key, days, limit, offset })) });
        } catch (err) { res.status(500).json({ success: false, error: err.message }); }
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
