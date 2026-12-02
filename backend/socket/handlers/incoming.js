'use strict';
/**
 * Socket.io hub handlers: Incoming WhatsApp messages and reactions (service_new_message also runs the AI auto-reply until B-5.5).
 * Moved out of server.js unchanged (Phase B-5.4); socket/hub.js registers them on every connection.
 */
const crypto = require('crypto'); // node:crypto: the global `crypto` is WebCrypto, which has no createHash

module.exports = function register(socket, ctx) {
    const { UPLOADS_DIR, aiService, assetFileExists, chatAi, chatWorkspace, createAiDraft, db, debugLog,
        draftReplyText, emitToChat, fs, getFileHash, handleSourceMessage, io, path, phoneFormatter,
        storedFilename, vectorService, webPush } = ctx;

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
                    const languageNeutralParser = require('../../utils/languageNeutralParser');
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
};
