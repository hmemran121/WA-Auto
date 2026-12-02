/**
 * Chat inbox API: media re-download, conversations, team inbox, saved filters, SLA report, push, chat AI.
 * Moved out of server.js unchanged (Phase B-5: route modules). Everything it needs comes in `ctx`.
 */
'use strict';

const { getWaStatus, state: hub } = require('../socket/hub-state');

module.exports = function register(app, ctx) {
    const { MEDIA_REQUEST_TIMEOUT_MS, UPLOADS_DIR, chatAi, chatSla, chatViews,
        chatWorkspace, conversations, createAiDraft, db, emitToChat,
        emitToService, fs, io, path, server,
        storedFilename, uploadsDir, vectorService, webPush, } = ctx;

    // --- Media re-download: a stored message whose file is missing (e.g. it failed when it arrived) ---
    app.post('/api/messages/:id/download-media', async (req, res) => {
        try {
            const id = parseInt(req.params.id, 10);
            const { rows } = await require('../core/database/db-pg').query(
                'SELECT id, number, whatsapp_id, media_path, media_type, chat_kind FROM messages WHERE id = $1', [id]
            );
            const msg = rows[0];
            if (!msg) return res.status(404).json({ success: false, error: 'Message not found' });
            if (msg.media_path) return res.json({ success: true, media_path: msg.media_path, media_type: msg.media_type, already: true });
            if (!msg.whatsapp_id || !/^(true|false)_/.test(msg.whatsapp_id)) {
                return res.status(400).json({ success: false, error: 'This message has no complete WhatsApp id; its media cannot be fetched.' });
            }
            if (getWaStatus().state !== 'ready') return res.status(503).json({ success: false, error: 'WhatsApp is not connected.' });

            const requestId = `media:${id}:${Date.now()}`;
            const result = await new Promise((resolve) => {
                const timer = setTimeout(() => { hub.mediaRequests.delete(requestId); resolve({ ok: false, error: 'WhatsApp did not answer in time.' }); }, MEDIA_REQUEST_TIMEOUT_MS);
                hub.mediaRequests.set(requestId, (r) => { clearTimeout(timer); resolve(r); });
                emitToService(io, 'service_download_media', { requestId, whatsappId: msg.whatsapp_id });
            });
            if (!result.ok || !result.media || !result.media.data) {
                return res.status(422).json({ success: false, error: result.error || 'Media is no longer available on WhatsApp.' });
            }
            const filename = storedFilename(result.media.mimetype);
            await fs.promises.writeFile(path.join(UPLOADS_DIR, filename), result.media.data, 'base64');
            const mediaPath = `/uploads/${filename}`;
            const mediaType = String(result.media.mimetype || msg.media_type || '').slice(0, 50) || null;
            await require('../core/database/db-pg').query('UPDATE messages SET media_path = $2, media_type = $3 WHERE id = $1', [id, mediaPath, mediaType]);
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
            const last = await require('../core/database/db-pg').query(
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
            const kindRow = await require('../core/database/db-pg').query('SELECT kind FROM conversations WHERE chat_key = $1', [key]);
            const isGroup = (kindRow.rows[0] && kindRow.rows[0].kind !== 'direct') || require('../core/messaging/source-policy').looksLikeGroupKey(key);
            if (!/^\d{6,}$/.test(key) || isGroup) return res.status(400).json({ success: false, error: 'Orders can only be drafted from a customer chat (not a group).' });
            const extract = await chatAi.extractOrder({ chatKey: key });
            if (!extract.items.length) return res.status(422).json({ success: false, error: 'No order request found in this chat.' });
            const lastMsg = await require('../core/database/db-pg').query(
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
};
