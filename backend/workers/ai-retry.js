'use strict';
// AI retry: retries failed AI replies and queues un-replied messages every 2 minutes.
// Moved out of server.js unchanged (Phase B-5.2). Started by workers/index.js (never under NODE_ENV=test).

const start = ({ db, aiService, phoneFormatter, parseJson }) => {
    /**
     * AI Generation Retry Worker (Business Continuity)
     * Picks up failed AI generation tasks from the queue and retries them.
     * This ensures no customer message goes unanswered due to temporary AI outages.
     */
    const recoverUnrepliedMessages = async () => {
        try {
            const profile = await db.getBusinessProfile();
            if (!profile || profile.ai_auto_reply_enabled !== 'true') return;

            const unreplied = await db.getUnrepliedIncomingMessages(24);
            if (!unreplied || unreplied.length === 0) return;

            console.log(`[Offline-Recovery] 🔄 Found ${unreplied.length} un-replied customer messages. Processing recovery...`);

            for (const msg of unreplied) {
                const customerNumber = msg.number;
                const text = msg.text;

                // 🛡️ Guard 1: Skip if human agent manually replied since customer message
                const hasReplied = await db.hasRepliedSince(customerNumber, msg.timestamp);
                if (hasReplied) {
                    console.log(`[Offline-Recovery] 🛑 Skipping ${customerNumber}. Manual reply detected.`);
                    continue;
                }

                // 🛡️ Guard 2: Skip if task is already in queue
                const isQueued = await db.isAIRetryQueuedForNumber(customerNumber);
                if (isQueued) continue;

                console.log(`[Offline-Recovery] ⚡ Auto-queuing recovery task for ${customerNumber}: "${text.substring(0, 30)}..."`);
                
                const enhancedContext = await db.getEnhancedConversationContext(customerNumber, 10);
                
                await db.addAIRetryTask(
                    customerNumber,
                    text,
                    {
                        context: enhancedContext.fullContext,
                        history: enhancedContext.fullContext,
                        userMessage: text,
                        businessName: profile.company_name,
                        customerNumber: customerNumber,
                        receivedAt: msg.timestamp,
                        notifyName: msg.contact_name || 'Customer'
                    }
                );
            }
        } catch (e) {
            console.error('[Offline-Recovery Error]', e.message);
        }
    };

    const startAIRetryWorker = () => {
        // Initial startup reset and unreplied recovery scan
        db.resetStaleAIRetryTasks()
            .then(() => recoverUnrepliedMessages())
            .catch(e => console.error('[AI-Retry] Startup reset error:', e));

        setInterval(async () => {
            // Periodically check for unreplied offline messages
            await recoverUnrepliedMessages();

            try {
                const pendingTasks = await db.getPendingAIRetryTasks(5);
                if (!pendingTasks || pendingTasks.length === 0) return;

                console.log(`[AI-Retry-Worker] 🔄 Attempting recovery for ${pendingTasks.length} pending AI tasks...`);

                for (const task of pendingTasks) {
                    try {
                        // Mark as processing to handle concurrent workers/restarts
                        await db.updateAIRetryStatus(task.id, 'processing');

                        const payload = parseJson(task.payload);
                        const { context, history, userMessage, businessName, customerNumber, receivedAt } = payload;

                        // 🛡️ SUPER HYBRID GUARD: Check if human already replied manually
                        if (receivedAt) {
                            const hasReplied = await db.hasRepliedSince(customerNumber, receivedAt);
                            if (hasReplied) {
                                console.log(`[AI-Hybrid] 🛑 Skipping retry for ${customerNumber}. Manual reply detected.`);
                                await db.deleteAIRetryTask(task.id);
                                continue;
                            }
                        }

                        // Execute AI generation
                        const aiResult = await aiService.generateAutoReply({
                            context,
                            history,
                            userMessage,
                            businessName,
                            customerNumber
                        });

                        if (aiResult && aiResult.reply) {
                            const cleanNumber = phoneFormatter.formatNumber(customerNumber);
                            const chatId = `${cleanNumber}@c.us`;

                            // Queue to Outbox (Standard Delivery)
                            await db.addOutgoingQueue(chatId, aiResult.reply, null, {}, {
                                customer_number: cleanNumber,
                                contactName: payload.notifyName || 'Customer',
                                isRecovered: true
                            });

                            // Mark as completed (Delete from queue)
                            await db.deleteAIRetryTask(task.id);
                            console.log(`[AI-Retry-Worker] ✅ Successfully recovered reply for ${customerNumber}`);
                        }
                    } catch (taskErr) {
                        console.error(`[AI-Retry-Worker] ❌ Retry failed for task ${task.id}:`, taskErr.message);
                        await db.updateAIRetryStatus(task.id, 'failed', taskErr.message);
                    }
                }
            } catch (err) {
                console.error('[AI-Retry-Worker Internal Error]', err);
            }
        }, 2 * 60000); // Check every 2 minutes
    };

    startAIRetryWorker();
};

module.exports = { start };
