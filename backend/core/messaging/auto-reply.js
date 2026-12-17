'use strict';
/**
 * AI auto-reply for an incoming direct WhatsApp message (Phase B-5.5). Moved out of the
 * service_new_message handler unchanged; the handler calls runAutoReply() once per stored message.
 *
 * Order: guards (AI on, customer not paused, text or a photo / voice note, never groups) -> photo /
 * voice note understood as text -> handover request -> system task -> cache layers (exact hash,
 * semantic vector; skipped for media) -> context + model reply -> handover / intel / auto summary
 * -> PLACE_ORDER becomes an order DRAFT (B-3) -> intent media -> reply queued in the outbox after a
 * human-like delay. Any error queues the message for the AI retry worker.
 *
 * deps: { db, aiService, vectorService, chatAi, webPush, emitToChat, io, createAiDraft, draftReplyText,
 *         phoneFormatter, debugLog, UPLOADS_DIR?, setTimeout?, setImmediate? } (timers are injectable for tests)
 *
 * Photos and voice notes (since 2026-12-03): a voice note is transcribed (chatAi.transcribe, shown to staff
 * as the transcript) and a photo described (chatAi.describeImage); that text is what the AI answers.
 * Switched off with the app setting ai_media_understanding = 'false'.
 */
const crypto = require('crypto'); // node:crypto: the global `crypto` is WebCrypto, which has no createHash
const languageNeutralParser = require('../../utils/languageNeutralParser');
const { mediaKind } = require('./media-kinds');
const { isShareableAnswer } = require('./cache-policy');

const UNCLEAR_AUDIO = '[অস্পষ্ট]';

// 🔒 GUARD 2: Specific keyword check for MANUAL handover request
// A person is asked for, not just mentioned: "৫ জন মানুষের জন্য কত কেজি?" used to count and got no answer at all.
const PERSON = '(?:মানুষ|মালিক|ম্যানেজার|প্রতিনিধি|এজেন্ট|স্টাফ)';
const HANDOVER_PATTERN = new RegExp([
    '\\b(?:human|agent|real person|customer (?:care|support|service))\\b',
    'কাস্টমার (?:কেয়ার|কেয়ার|সাপোর্ট|সার্ভিস)', 'ভোক্তা অধিকার',
    `${PERSON}(?:ের|র)? (?:সাথে|সঙ্গে|নাম্বার|নম্বর)`, `${PERSON}(?:কে)? (?:দেন|দিন|দাও|চাই|লাগবে|ডাকেন|ডাকুন)`,
    '\\b(?:manush|malik|manager)(?:er| er)? (?:sathe|shathe|songe|number)',
].join('|'), 'i');
const HANDOVER_TITLE = '🙋 কাস্টমার মানুষের সাথে কথা বলতে চান';
const HANDOVER_CONFIRMATION = 'আপনার অনুরোধ পেয়েছি। আমাদের একজন প্রতিনিধি যত দ্রুত সম্ভব এখানেই আপনার সাথে কথা বলবেন। ধন্যবাদ।';
const ORDER_NOT_UNDERSTOOD = 'আপনার অর্ডারের পণ্যগুলো ঠিক বুঝতে পারিনি। অনুগ্রহ করে পণ্যের নাম ও পরিমাণ আরেকবার লিখবেন? আমাদের টিমও আপনার সাথে যোগাযোগ করবে।';
const ORDER_RECEIVED = 'ধন্যবাদ! আপনার অর্ডারের অনুরোধ পেয়েছি। আমাদের টিম যাচাই করে শীঘ্রই মোট বিলসহ মেমো পাঠাবে।';

const isHandoverRequest = (text) => HANDOVER_PATTERN.test(text);

const normalizeQuery = (text) => text.trim().toLowerCase()
    .replace(/[?।!]/g, '')
    .replace(/\s+/g, ' ');

/** Marks the chat for a human and alerts staff (socket + push). */
const raiseHandover = async (deps, number, name) => {
    const { db, emitToChat, io, webPush } = deps;
    await db.updateCustomerAIStatusByNumber(number, { handover_requested: 1 });
    emitToChat(io, 'handover_alert', { number, name });
    webPush.notify(null, { type: 'handover', chatKey: number, tag: `handover-${number}`, title: HANDOVER_TITLE, body: name || number }).catch(() => {});
};

/** Layer 1: exact cache by the hash of the normalized question. */
const exactCache = async (deps, normalizedQuery) => {
    const { db } = deps;
    const queryHash = crypto.createHash('sha256').update(normalizedQuery).digest('hex');
    let cachedResponse = null;
    try {
        cachedResponse = await db.getCachedAIResponse(queryHash);
    } catch (e) {}
    // The similarity threshold setting is read here as before (the semantic lookup uses its own default)
    try {
        await db.getSetting('cache_similarity_threshold');
    } catch (e) {}
    return cachedResponse;
};

/**
 * Layer 2: universal vector semantic cache (active for all messages except dynamic maths and personal
 * context). Returns { cachedResponse, queryEmbedding }; the embedding is reused for the model context.
 */
const semanticCache = async (deps, text, normalizedQuery, queryAnalysis) => {
    const { vectorService } = deps;
    let queryEmbedding = null;
    if (queryAnalysis.isDynamicMath || queryAnalysis.isContextDependent) return { cachedResponse: null, queryEmbedding };
    try {
        queryEmbedding = await vectorService.generateEmbedding(normalizedQuery);
        const semanticHit = await vectorService.getSemanticCachedResponse(text, null, 'default', queryEmbedding);
        if (semanticHit) {
            return { cachedResponse: { response_text: typeof semanticHit === 'string' ? semanticHit : JSON.stringify(semanticHit) }, queryEmbedding };
        }
    } catch (e) { console.error('[Cache] Semantic Error:', e.message); }
    return { cachedResponse: null, queryEmbedding };
};

/** A cache row becomes the same shape as a model result. Its intel is about whoever asked first: never used. */
const fromCache = (cachedResponse) => {
    try {
        const parsedHit = JSON.parse(cachedResponse.response_text);
        return { reply: parsedHit.reply || cachedResponse.response_text, handover: false, action: null, cached: true };
    } catch (e) {
        return { reply: cachedResponse.response_text, handover: false, action: null, cached: true };
    }
};

/** Layer 3: full model reply; answers that hold nothing about this customer are written to the semantic cache. */
const generateReply = async (deps, { text, from, cleanFrom, notifyName, profile, enhancedContext, queryEmbedding, queryAnalysis }) => {
    const { db, aiService, vectorService } = deps;
    const version = await vectorService.getCatalogVersion(); // before the context is read
    const contextStr = await vectorService.getUnifiedContextWithEmb(text, from, queryEmbedding);
    const aiResult = await aiService.generateAutoReply({
        context: contextStr,
        history: enhancedContext.fullContext,
        userMessage: text,
        businessName: profile.company_name,
        customerNumber: from,
    });

    // Save to Cache if it's a static FAQ browsing query (vector-service checks the question itself)
    if (queryAnalysis.isStaticFAQ && isShareableAnswer(aiResult, { context: enhancedContext })) {
        try {
            const customer = await db.getCustomerByNumber(cleanFrom);
            if (!isShareableAnswer(aiResult, { context: enhancedContext, names: [notifyName, customer && customer.name] })) return aiResult;
            const detectedIntent = aiResult.detected_intent || (aiResult.intel ? aiResult.intel.detected_intent : 'GENERAL');
            await vectorService.setSemanticCachedResponse(text, detectedIntent, { reply: aiResult.reply }, 'default', { version });
        } catch (e) { console.error('[Cache] Save Error:', e.message); }
    }
    return aiResult;
};

/** 🧠 CRM intel + behavioural scores (bargaining raises price sensitivity, engagement raises interest). */
const syncIntel = async (deps, cleanFrom, text, intel) => {
    const { db, io } = deps;
    try {
        await db.updateCustomerIntel(cleanFrom, intel);
        const customer = await db.getCustomerByNumber(cleanFrom);
        let interestScore = customer ? (customer.interest_score || 0) : 0;
        let sensitivityScore = customer ? (customer.price_sensitivity_score || 0) : 0;

        if (intel.tags?.some((t) => /bargain|discount|cheap|price/i.test(t))) {
            sensitivityScore = Math.min(100, sensitivityScore + 15);
        }
        if (text.length > 20) interestScore = Math.min(100, interestScore + 5);
        if (intel.lifecycle_stage === 'opportunity') interestScore = Math.min(100, interestScore + 10);

        await db.updateCustomerMetrics(cleanFrom, { interest_score: interestScore, price_sensitivity_score: sensitivityScore });
        io.emit('contact_updated', {
            number: cleanFrom,
            intel,
            metrics: { interest_score: interestScore, price_sensitivity_score: sensitivityScore },
        });
    } catch (intelErr) {
        console.error('[AI] Failed to sync intelligence:', intelErr);
    }
};

/**
 * Phase B-3: AI orders are DRAFTS. Only items / quantities / address are taken from the AI; prices come
 * from the catalog, nothing is charged or taken from stock until staff confirm, and the reply never
 * states a total. One draft per message. Returns the reply text to send.
 */
const applyOrderDraft = async (deps, { aiResult, cleanNumber, notifyName, whatsappId, savedMsgId }) => {
    const { createAiDraft, draftReplyText, io, debugLog } = deps;
    try {
        const extract = aiResult.intel.extract;
        const draft = await createAiDraft({
            customerNumber: cleanNumber,
            customerName: extract.name || notifyName,
            address: aiResult.intel.address || extract.address || null,
            extract,
            sourceMessageId: whatsappId || `msg:${savedMsgId}`,
        });
        if (!draft) return ORDER_NOT_UNDERSTOOD;
        if (!draft.replayed) io.emit('order_created', draft.order);
        debugLog(`[OMS] 📝 AI draft #${draft.order.id} for ${cleanNumber}${draft.unmatched.length ? ` (needs review: ${draft.unmatched.join(', ')})` : ''}`);
        return draftReplyText(draft.order);
    } catch (orderErr) {
        console.error('[OMS] Error creating AI draft:', orderErr);
        return ORDER_RECEIVED;
    }
};

/** Media attached to a non-order intent (e.g. a price list image) goes to the outbox first. */
const queueIntentMedia = async (deps, { action, chatId, cleanNumber, notifyName }) => {
    const { db, debugLog } = deps;
    const intentMedia = await db.getIntents().then((list) => list.find((i) => i.intent_tag === action));
    if (!intentMedia) return;
    try {
        await db.addOutgoingQueue(chatId, null, { url: intentMedia.media_url, type: intentMedia.media_type }, {}, {
            customer_number: cleanNumber, contactName: notifyName, isMedia: true,
        });
    } catch (qErr) {
        console.error('[AI Hook] Failed to queue media intent:', qErr.message);
    }
    debugLog(`[AI Hook] 📦 Automated Media Queued for intent: ${action}`);
};

/**
 * The message goes to the AI retry queue (workers/ai-retry.js). Only the message itself is saved: building the AI
 * context here needed the same AI service that had just failed, and the task was then lost.
 */
const queueRetry = async ({ db }, { from, text, notifyName, timestamp, savedMsgId, whatsappId, media }) => {
    try {
        await db.addAIRetryTask(from, text, {
            userMessage: text,
            customerNumber: from,
            notifyName,
            receivedAt: timestamp, // The anchor for "answered meanwhile?"
            messageId: savedMsgId,
            whatsappId,
            mediaPath: (media && media.path) || null,
            mediaType: (media && media.type) || null,
        });
        console.log(`[AI Hook] 📦 Generation Task saved to Retry Queue for ${from}`);
        return true;
    } catch (queueErr) {
        console.error('[AI Hook] CRITICAL: Failed to save retry task:', queueErr.message);
        return false;
    }
};

/**
 * A photo or voice note as text the AI can answer: { kind, text } (text null when it could not be
 * understood), or null when there is nothing to understand or the feature is switched off.
 */
const understandMedia = async (deps, msg) => {
    const kind = mediaKind(msg.media && msg.media.type);
    if (!kind || !msg.savedMsgId) return null;
    try {
        if ((await deps.db.getSetting('ai_media_understanding')) === 'false') return null;
    } catch (e) { /* setting unreadable: keep the default (on) */ }
    const uploadsDir = deps.UPLOADS_DIR || require('../../utils/uploads').UPLOADS_DIR;
    try {
        if (kind === 'audio') {
            const out = await deps.chatAi.transcribe({ messageId: msg.savedMsgId, uploadsDir });
            if (!out.cached) deps.emitToChat(deps.io, 'message_transcribed', { id: out.id, number: out.number, transcript: out.transcript });
            const transcript = String(out.transcript || '').trim();
            return { kind, text: transcript && transcript !== UNCLEAR_AUDIO ? transcript : null };
        }
        const out = await deps.chatAi.describeImage({ messageId: msg.savedMsgId, uploadsDir, caption: msg.text || null });
        if (!out.cached) deps.emitToChat(deps.io, 'message_image_described', { id: out.id, number: out.number, description: out.description });
        return { kind, text: String(out.description || '').trim() || null };
    } catch (e) {
        console.error(`[AI Hook] Could not understand the ${kind}:`, e.message);
        return { kind, text: null };
    }
};

/** What the AI answers: the caption plus the transcript, or a bracketed photo description plus the caption. */
const textForMedia = (caption, understood) => {
    const cap = caption && String(caption).trim() ? String(caption).trim() : '';
    if (understood.kind === 'audio') return cap ? `${cap}\n${understood.text}` : understood.text;
    return `[গ্রাহক একটি ছবি পাঠিয়েছেন। ছবিতে: ${understood.text}]${cap ? `\n${cap}` : ''}`;
};

/**
 * msg: { from (raw sender id), cleanFrom (formatted number), text, notifyName, whatsappId, savedMsgId, timestamp,
 *        media? { path, type }, isRetry? (from workers/ai-retry.js: a failure is returned, not queued again) }
 * Resolves with what happened: { status: 'off' | 'media-unreadable' | 'handover' | 'system-task' | 'no-reply' |
 * 'queued' | 'retry', aiResult? }
 */
const runAutoReply = async (deps, msg) => {
    const { db, chatAi, emitToChat, io, phoneFormatter, debugLog } = deps;
    const later = deps.setTimeout || setTimeout;
    const soon = deps.setImmediate || setImmediate;
    const { from, cleanFrom, notifyName, whatsappId, savedMsgId, timestamp } = msg;
    let text = msg.text;
    let usedMedia = false;

    try {
        const profile = await db.getBusinessProfile();
        const aiStatus = await db.getCustomerAIStatus(cleanFrom);

        // 🔒 GUARD 1: Global and Customer-specific AI status checks; the AI never answers groups
        const isAIEnabled = profile.ai_auto_reply_enabled === 'true';
        const isCustomerPaused = aiStatus.ai_paused === 1;
        const hasMedia = !!mediaKind(msg.media && msg.media.type);
        if (!(isAIEnabled && !isCustomerPaused && (text || hasMedia) && !from.includes('@g.us'))) return { status: 'off' };

        if (hasMedia) {
            const understood = await understandMedia(deps, msg);
            if (understood && understood.text) {
                text = textForMedia(msg.text, understood);
                usedMedia = true;
            } else if (!text) {
                return { status: 'media-unreadable', kind: understood ? understood.kind : null };
            }
        }

        if (isHandoverRequest(text)) {
            await raiseHandover(deps, from, notifyName);
            // Staff may be away: the customer must not be left without any answer
            const number = phoneFormatter.formatNumber(from);
            try {
                await db.addOutgoingQueue(`${number}@c.us`, HANDOVER_CONFIRMATION, null, {}, { customer_number: number, contactName: notifyName, kind: 'handover_confirmation' });
            } catch (qErr) {
                console.error('[AI Hook] Failed to queue the handover confirmation:', qErr.message);
            }
            return { status: 'handover' };
        }

        let queryAnalysis = languageNeutralParser.analyzeQueryIntent(text);
        // 🛡️ GUARD 2.5: Silently ignore internal system tasks (e.g. 'Task: auto_reply')
        if (queryAnalysis.isSystemTask) {
            console.log(`[Hub] 🛑 Internal system task string ignored: "${text.substring(0, 30)}"`);
            return { status: 'system-task' };
        }

        const normalizedQuery = normalizeQuery(text);
        // A photo or voice note is never answered from (or written to) the caches: two photos can share a caption
        if (usedMedia) queryAnalysis = { ...queryAnalysis, isStaticFAQ: false };
        let cachedResponse = usedMedia ? null : await exactCache(deps, normalizedQuery);
        // Step 1: Fetch Enhanced Context (Summary + Last 10 Raw Messages)
        const enhancedContext = await db.getEnhancedConversationContext(from, 10);
        let queryEmbedding = null;
        if (!cachedResponse && !usedMedia) ({ cachedResponse, queryEmbedding } = await semanticCache(deps, text, normalizedQuery, queryAnalysis));

        let aiResult;
        if (cachedResponse) {
            console.log(`[Cache Hit] 🎯 Fast AI Cache Response served for: "${text.substring(0, 30)}..."`);
            aiResult = fromCache(cachedResponse);
        } else {
            aiResult = await generateReply(deps, { text, from, cleanFrom, notifyName, profile, enhancedContext, queryEmbedding, queryAnalysis });
        }

        if (!aiResult.reply) return { status: 'no-reply', aiResult };

        const cleanNumber = phoneFormatter.formatNumber(from);
        const chatId = `${cleanNumber}@c.us`;

        // 🕒 Adaptive Human-Mimic Delay: Bot Protection (Unified Delay)
        const wordCount = aiResult.reply.split(/\s+/).length;
        const thinkingDelay = Math.min(3000, 800 + (wordCount * 80));
        console.log(`[AI] Calculated mimic delay: ${thinkingDelay}ms for "${cleanNumber}"`);

        if (aiResult.handover) await raiseHandover(deps, cleanFrom, notifyName);
        if (aiResult.intel) await syncIntel(deps, cleanFrom, text, aiResult.intel);

        // 📦 Long memory: the chat summary is refreshed in the background every chatAi.AUTO_SUMMARY_EVERY
        // new messages. The same summary is the staff "সারাংশ".
        soon(() => {
            chatAi.autoSummarizeIfDue(cleanFrom, (out) => {
                emitToChat(io, 'conversation_summary_updated', { chat_key: cleanFrom, at: out.at, source: 'auto' });
            });
        });

        // Step 4: [INTENT AUTOMATION / ORDER MANAGEMENT]
        if (aiResult.action === 'PLACE_ORDER' && aiResult.intel?.extract) {
            aiResult.reply = await applyOrderDraft(deps, { aiResult, cleanNumber, notifyName, whatsappId, savedMsgId });
        }
        if (aiResult.action && aiResult.action !== 'PLACE_ORDER') {
            await queueIntentMedia(deps, { action: aiResult.action, chatId, cleanNumber, notifyName });
        }

        // PRODUCTION-GRADE: Queue response in Outbox for guaranteed delivery
        later(async () => {
            try {
                await db.addOutgoingQueue(chatId, aiResult.reply, null, {}, { customer_number: cleanNumber, contactName: notifyName });
                debugLog(`[AI Hook] 📦 Message queued for ${cleanNumber}`);
            } catch (qErr) {
                console.error('[AI Hook] Failed to queue message:', qErr.message);
            }
        }, thinkingDelay);

        debugLog(`[AI Hook] Smart-Reply for ${cleanNumber}. Handover: ${aiResult.handover}`);
        return { status: 'queued', aiResult, delayMs: thinkingDelay, ...(usedMedia ? { understoodText: text } : {}) };
    } catch (err) {
        console.error('[AI Hook] Error during auto-reply generation. Queuing for retry:', err.message);
        if (!msg.isRetry) await queueRetry(deps, msg);
        debugLog(`[AI Hook] ❌ Error: ${err.message}`);
        return { status: 'retry', error: err.message };
    }
};

module.exports = { runAutoReply, isHandoverRequest, normalizeQuery, HANDOVER_PATTERN, HANDOVER_CONFIRMATION };
