// Gemini and other providers are created by core/ai/providers.js (AI key pool)
const db = require('./db');
require('dotenv').config();

// Estimated paid-tier prices: core/ai/pricing.js. Usage log: core/repositories/ai-usage.js (ai_logs)
const { estimateCost } = require('./core/ai/pricing');
const aiUsage = require('./core/repositories/ai-usage');

const CONTEXT_TOKEN_BUDGET = 8000;
const CHARS_PER_TOKEN_ESTIMATE = 3.5;

function truncateContext(context, budgetTokens = CONTEXT_TOKEN_BUDGET) {
    if (!context) return "";
    const maxChars = budgetTokens * CHARS_PER_TOKEN_ESTIMATE;
    if (context.length <= maxChars) return context;
    
    // Smart truncation — Pinned/Guaranteed data সবসময় রাখো
    const sections = context.split('\n\n');
    const priority = ['[GUARANTEED TRUTH', '[CUSTOMER PROFILE', '[OFFICIAL PROFILE'];
    
    let result = '';
    for (const p of priority) {
        const sec = sections.find(s => s.startsWith(p));
        if (sec) result += sec + '\n\n';
    }
    for (const sec of sections) {
        if (result.length + sec.length < maxChars && !priority.some(p => sec.startsWith(p))) {
            result += sec + '\n\n';
        }
    }
    return result;
}

function extractIntelRobust(text) {
    let match = text.match(/\[INTEL:\s*({[\s\S]*?})\]/);
    if (match) {
        try { return JSON.parse(match[1]); } catch {}
    }
    const lastBrace = text.lastIndexOf('{');
    const lastEnd = text.lastIndexOf('}');
    if (lastBrace > -1 && lastEnd > lastBrace) {
        try { return JSON.parse(text.slice(lastBrace, lastEnd + 1)); } catch {}
    }
    try {
        const relaxed = text.match(/\[INTEL:\s*(.+)\]/s);
        if (relaxed) return JSON.parse(relaxed[1].replace(/'/g, '"').replace(/,\s*}/g, '}'));
    } catch {}
    return null;
}

// Key selection, rotation and quota rests: core/ai/pool.js (the AI key pool, 2026-12-03)
const aiPool = require('./core/ai/pool');
const { classifyError } = require('./core/ai/providers');

/**
 * Logs one successful AI call (ai_logs): the key / provider / model that ran it, real tokens and the
 * estimated paid-tier cost.
 */
const handleLogging = async (config, purpose, result, latency) => {
    try {
        const { inputTokens = 0, outputTokens = 0, finalOutput, metadata } = result;
        await aiUsage.logAIInteraction({
            customer_number: metadata?.customer_number || 'SYSTEM',
            user_query: metadata?.query || `Task: ${purpose}`,
            ai_response: typeof finalOutput === 'string' ? finalOutput : JSON.stringify(finalOutput),
            context_used: metadata?.context || null,
            confidence_score: metadata?.confidence || 1.0,
            is_handover: metadata?.handover || 0,
            intel: metadata?.intel || null,
            api_config_id: config.id,
            purpose,
            input_tokens: inputTokens,
            output_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
            cost: estimateCost(config.model, inputTokens, outputTokens),
            latency,
            detected_intent: metadata?.detected_intent || 'GENERAL',
            provider: config.provider,
            model: config.model,
            key_label: config.name,
            status: 'ok',
        });
        if (config.id) await db.updateAIConfig(config.id, { usage_count: (config.usage_count || 0) + 1 });
    } catch (e) {
        console.error('[Logging Manager Fail]', e.message || e);
    }
};

/** Logs one failed AI call (quota, auth, transient, other) so the owner can see where quota went. */
const logFailure = async (config, purpose, err, kind, latency) => {
    try {
        await aiUsage.logAIInteraction({
            customer_number: 'SYSTEM', user_query: `Task: ${purpose}`, ai_response: null, api_config_id: config.id, purpose,
            input_tokens: 0, output_tokens: 0, total_tokens: 0, cost: 0, latency,
            provider: config.provider, model: config.model, key_label: config.name,
            status: 'error', error_kind: kind, error_message: String((err && err.message) || err).replace(/\s+/g, ' '),
        });
    } catch (e) {
        console.error('[Logging Manager Fail]', e.message || e);
    }
};

/**
 * Wraps a model so the real token counts come from the provider's answer (usageMetadata, free) instead of
 * extra countTokens requests (two more API calls per task before). countTokens becomes a local estimate.
 */
const trackUsage = (model) => {
    const usage = { input: 0, output: 0, answers: 0 };
    const tracked = {
        async generateContent(input) {
            const result = await model.generateContent(input);
            const u = result && result.response && result.response.usageMetadata;
            if (u) {
                usage.input += u.promptTokenCount || 0;
                usage.output += (u.candidatesTokenCount || 0) + (u.thoughtsTokenCount || 0);
                usage.answers += 1;
            }
            return result;
        },
        async countTokens(input) {
            const text = typeof input === 'string' ? input : JSON.stringify(input || '');
            return { totalTokens: Math.ceil(text.length / 4) };
        },
    };
    return { tracked, usage };
};

/**
 * Retries one key on a transient network / 503 error (short backoff). Quota and auth errors are not retried
 * here: the pool moves on to the next key instead of burning more of the exhausted quota.
 */
const withRetry = async (fn, maxRetries = 2, initialDelay = 1500) => {
    let lastError;
    for (let i = 0; i < maxRetries; i++) {
        try {
            return await fn();
        } catch (e) {
            lastError = e;
            if (classifyError(e) !== 'transient' || i === maxRetries - 1) throw e;
            const delay = initialDelay * Math.pow(2, i);
            console.warn(`[AI-Retry] Transient error (${String(e.message || '').slice(0, 80)}). Retrying in ${delay}ms... (Attempt ${i + 1}/${maxRetries})`);
            await new Promise((r) => setTimeout(r, delay));
        }
    }
    throw lastError;
};

/**
 * Runs an AI task on the key pool: the first usable key is tried; when its quota is used up it rests until
 * the quota returns and the next key takes over (core/ai/pool.js). A key that cannot read the input (audio
 * on a text-only model) is skipped. Resolves the task's finalOutput.
 */
const executeAITask = async (taskName, logicFn) => {
    const configs = await aiPool.candidates();
    if (!configs.length) throw new Error('No AI API configurations available (all keys are resting or disabled).');
    let lastError = null;
    const skipped = [];

    for (const config of configs) {
        const startTime = Date.now();
        try {
            const { tracked, usage } = trackUsage(aiPool.modelFor(config));
            const result = await withRetry(() => logicFn(tracked, config));
            if (usage.answers && result && typeof result === 'object') {
                result.inputTokens = usage.input;
                result.outputTokens = usage.output;
            }
            // awaited: round-robin reads last_used_at for the very next task
            await aiPool.onSuccess(config).catch((e) => console.error('[Brain] Could not record success:', e.message));
            handleLogging(config, taskName, result, Date.now() - startTime).catch((e) => console.error('[Logging Error]', e));
            console.log(`[Brain] Task "${taskName}" completed successfully via ${config.name}.`);
            return result.finalOutput;
        } catch (e) {
            lastError = e;
            const kind = await aiPool.onFailure(config, e).catch(() => classifyError(e));
            if (kind === 'unsupported') { skipped.push(config.name); continue; }
            logFailure(config, taskName, e, kind, Date.now() - startTime);
            const msg = String(e.message || '').replace(/\s+/g, ' ').slice(0, 160);
            const note = kind === 'quota' ? 'quota used up, resting it and switching key' : kind === 'auth' ? 'key rejected, disabled' : `${kind} error, switching key`;
            console.warn(`[Brain] Task "${taskName}" failed with ${config.name} (${note}): ${msg}`);
        }
    }

    if (!lastError || classifyError(lastError) === 'unsupported') {
        throw new Error(`AI System Exhausted. No key can read this input (skipped: ${skipped.join(', ') || 'none'}).`);
    }
    throw new Error(`AI System Exhausted. All retries failed. Last Error: ${lastError?.message}`);
};

const generateTemplate = async (prompt, category = 'General', useSpintax = false) => {
    return executeAITask('template_generation', async (model, config) => {
        let spintaxInstruction = "";
        if (useSpintax) {
            spintaxInstruction = `
        - USE SPINTAX FORMAT for greetings, sign-offs, and key action words.
        - Spintax format: {option1|option2|option3}.`;
        }

        const systemPrompt = `You are a professional WhatsApp marketing expert. 
        Generate a compelling message template for: "${prompt}".
        Category: ${category}.${spintaxInstruction}
        Respond ONLY with the message body.`;

        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const text = response.text().trim();
        const outputTokens = await model.countTokens(text);

        return {
            finalOutput: text,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens,
            metadata: { query: prompt }
        };
    });
};

const generateSmartReply = async ({ context, history, userMessage, businessName, customerNumber }) => {
    return executeAITask('auto_reply', async (model, config) => {

        // ── Dynamic Config Loading (Zero Hardcode Architecture) ─────────────
        const [
            taggingRulesResult,
            aiPersonaResult,
            aiToneGuideResult,
            aiFunnelRulesResult,
            aiStage3TemplateResult,
            businessProfileResult,
            aiCustomInstructionsResult,
        ] = await Promise.allSettled([
            db.getSetting('ai_tagging_rules'),
            db.getSetting('ai_persona'),
            db.getSetting('ai_tone_guide'),
            db.getSetting('ai_funnel_rules'),
            db.getSetting('ai_stage3_template'),
            db.getBusinessProfile(),
            db.getSetting('ai_custom_instructions'),
        ]);

        const getValue = (settled, fallback) =>
            settled.status === 'fulfilled' && settled.value ? settled.value : fallback;

        const aiCustomInstructions = getValue(aiCustomInstructionsResult, '');

        const profile = getValue(businessProfileResult, {});

        // ── Business Operational Config (from DB — NOT hardcoded) ───────────
        const deliveryInside    = profile.delivery_charge_inside  || 'Contact us for details';
        const deliveryOutside   = profile.delivery_charge_outside || 'Contact us for details';
        const deliveryTimeframe = profile.delivery_timeframe      || 'N/A';
        const paymentMethods    = profile.payment_methods         || 'N/A';
        const returnPolicy      = profile.return_policy           || 'N/A';
        const refundPolicy      = profile.refund_policy           || 'N/A';
        const exchangePolicy    = profile.exchange_policy         || 'N/A';
        const operatingHours    = profile.operating_hours         || 'N/A';
        const businessAddress   = profile.address                 || 'N/A';
        const contactPhone      = profile.contact_phone           || 'N/A';
        const contactEmail      = profile.contact_email           || 'N/A';
        const websiteUrl        = profile.main_website_url        || 'N/A';
        const bizName           = businessName || profile.company_name || 'our business';

        // ── AI Behavior Rules (from DB with smart fallbacks) ────────────────
        const taggingRules = getValue(taggingRulesResult,
            '1. Assign #HighValue if strong purchase intent is detected.\n' +
            '2. Assign #PriceSensitive if they negotiate or ask for discounts.\n' +
            '3. Assign #Returning if they mention or reference previous orders.'
        );

        const aiPersona = getValue(aiPersonaResult,
            `You are a world-class senior sales representative for "${bizName}". ` +
            `You are professional, empathetic, knowledgeable, and focused on delivering a premium customer experience.`
        );

        const aiToneGuide = getValue(aiToneGuideResult,
            `- Sound like a real, warm human — never robotic or template-like.
           - Automatically detect and match the customer's language (Bangla, English, or mixed).
           - Use emojis naturally and sparingly.
           - Be concise. Don't repeat information unnecessarily.
           - Never use time-stamps or filler words like "today" / "আজ" unless the customer used them first.`
        );

        const aiFunnelRules = getValue(aiFunnelRulesResult,
            `STAGE 1 — BROWSING (Customer is exploring):
             - Customer asks about price, size, color, availability, or product details.
             - Action: Provide ONLY the requested info. Close with a friendly open-ended question to keep dialogue flowing.
             - FORBIDDEN: Do NOT ask for Name, Address, or Phone Number at this stage.

           STAGE 2 — BUYING INTENT (Customer wants to order):
             - Triggered by: "অর্ডার করবো", "how to order", "I want this", or confirming a item/size/quantity.
             - CART REVIEW & DISAMBIGUATION:
               * Explicit Items: If customer explicitly selected specific items (e.g. "আমি ২ কেজি ইলিশ আর ১টি রুই নিব"), summarize ONLY those items.
               * Multi-Item Browsing: If customer asked about 3+ items without confirming which ones to buy, do NOT bill all items. List the discussed items clearly and ask: "আপনার পছন্দ করা এই আইটেমগুলোর মধ্যে কোন কোনগুলো এবং কত পরিমাণ অর্ডার কনফার্ম করতে চাচ্ছেন?"
               * Item Exclusions: If customer says "X বাদ দাও" or "X লাগবে না", immediately remove X from order.
             - Action: Summarize chosen items + quantities (no total). Mention the shipping charge rates (${deliveryInside} / ${deliveryOutside}). Ask for Full Name, Address, Phone.

           STAGE 3 — FINAL CONFIRMATION (All details collected):
             - Present clean order review. Ask for explicit final confirmation.
             - ONLY append [ACTION: PLACE_ORDER] when customer says "Yes", "Confirm", "অর্ডার কনফার্ম করো" or equivalent affirmation.`
        );

        const aiStage3Template = getValue(aiStage3TemplateResult,
            `Please review your order before I confirm:\n` +
            `📦 Items: [LIST_ITEMS]\n` +
            `💰 Final bill: our team will send it with the memo after checking prices and stock\n` +
            `📍 Address: [DELIVERY_ADDRESS]\n` +
            `📞 Phone: [PHONE]\n\n` +
            `Shall I go ahead and confirm this order?`
        );

        // ── Extract Detected Intent early for Modular Prompt Construction ─────
        const intentMatch = (context || '').match(/\[DETECTED INTENT:\s*([^\]]+)\]/);
        const detectedIntent = intentMatch ? intentMatch[1].trim() : 'GENERAL';

        const isPolicyOrGeneralIntent = ['POLICIES_RETURNS_EXCHANGE', 'PAYMENT_METHODS_DETAILS', 'STORE_LOCATION_INFO', 'LOCATION_COVERAGE', 'GENERAL', 'OUT_OF_SCOPE'].some(i => detectedIntent.includes(i));
        const isOrderIntent = ['ORDER_CONFIRMATION_BUYING', 'ORDER_MODIFICATION_CANCEL', 'GENERAL'].some(i => detectedIntent.includes(i));

        const operationalRulesBlock = isPolicyOrGeneralIntent ? `
═══ BUSINESS OPERATIONAL RULES ═══
- Payment Methods  : ${paymentMethods}
- Return Policy    : ${returnPolicy}
- Refund Policy    : ${refundPolicy}
- Exchange Policy  : ${exchangePolicy}
- Operating Hours  : ${operatingHours}
- Store Address    : ${businessAddress}
- Contact Phone    : ${contactPhone}
- Contact Email    : ${contactEmail}
- Website          : ${websiteUrl}
- Social Media     : ${profile.social_links || 'N/A'}
` : '';

        const stage3TemplateBlock = isOrderIntent ? `
3. ORDER CONFIRMATION TEMPLATE (Stage 3 only):
${aiStage3Template}
` : '';

        const crmTaggingBlock = isOrderIntent ? `
═══ INTELLIGENCE TASK ═══
Detect CRM signals based on these rules:
${taggingRules}
` : '';

        const customInstructionsBlock = aiCustomInstructions ? `
═══ CUSTOM BUSINESS INSTRUCTIONS & GUIDELINES ═══
${aiCustomInstructions}
` : '';

        const funnelRulesBlock = isOrderIntent ? aiFunnelRules : `Customer is exploring/asking info. Provide requested details warmly. Do NOT ask for address/phone at this stage.`;

        // ── Dynamic Math & Entity Detection (Domain Agnostic - Zero Hardcoding) ──
        const DYNAMIC_MATH_PATTERN = /(\d+(\.\d+)?\s*(kg|কেজি|gm|গ্রাম|পিস|টি|প্যাক|কেজির|টাকা|হিসাব|দাম কত|মোট কত)|হিসাব|ক্যালকুলেট)/i;
        const isMathQuery = DYNAMIC_MATH_PATTERN.test(userMessage);

        // Phase B-3 (Q4): the AI never states order totals; it gives the catalog rate and the quantity only.
        const mathInstructionBlock = isMathQuery ? `\n═══ QUANTITY / PRICE QUESTION ═══\nThe customer is asking about a quantity or weight (e.g. 6.5 kg).\n1. Give the exact unit rate(s) from the context below and repeat the quantity they asked for.\n2. Do NOT calculate or state a total amount: the final bill is prepared by our team and sent with the memo.\n` : '';

        const intelDirective = isOrderIntent 
            ? '4. ALWAYS append: [INTEL: {"tags": [...], "lifecycle_stage": "lead|prospect|customer", "sentiment": 0-100, "extract": {"name": "...", "address": "...", "phone": "...", "items": [{"product_id": null, "name": "product name as in the catalog", "qty": 1, "unit": "kg|pcs", "variant": null}]}}] (items, quantities and address ONLY: no prices, totals or discounts)'
            : '4. ALWAYS append: [INTEL: {"tags": ["product_inquiry"], "lifecycle_stage": "lead", "sentiment": 50, "extract": {"name": null, "address": null, "phone": null, "items": []}}]';
        // Tags: a small shared vocabulary so customers can be filtered (stored lower-case snake_case, max 20)
        // The words come from Settings › Campaign Rules › Tags (they add to the AI Tagging Instructions)
        let tagVocabulary = '';
        try {
            const tagPolicy = (await require('./core/messaging/campaign-policy').getPolicy()).tags;
            if (tagPolicy.hint_enabled && tagPolicy.vocabulary.length) {
                tagVocabulary = `   Tags: 1-3 short snake_case words; follow the tagging rules above, otherwise prefer ${tagPolicy.vocabulary.join(', ')}.`;
            }
        } catch (e) { /* policy unavailable: no hint */ }

        // ── Assembled System Prompt (100% Dynamic & Ultra-Lean) ──────────────
        const systemPrompt = `${aiPersona}

═══ CORE PROTOCOLS ═══

1. STRICT ACCURACY & CONVERSATION CART MEMORY:
   - ONLY discuss products, prices, and policies found in the provided context below.
   - NEVER fabricate prices, stock levels, or policies.
   - MULTI-ITEM CART ACCUMULATION: When a customer asks to order or confirm an order ("অর্ডার করব/অর্ডার কনফার্ম করতে চাই"), inspect the FULL CONVERSATION HISTORY. COMBINE ALL products/items agreed upon or requested throughout the conversation into the order summary (items and quantities only), unless the customer explicitly cancelled an item.
   - INVENTORY LISTING: When asked what varieties exist, list ALL matching in-stock items.

2. CONCISE & POLISHED RESPONSE FORMATTING:
   - NO UNWANTED CROSS-SELLING: Do NOT pitch unrelated product categories when a customer asks about a specific item, unless explicitly requested.
   - NO RE-EXPLAINING CONFIRMED SPECIFICATIONS: Once the customer selects a specific size/tier/quantity, do NOT re-explain the menu or pricing tier rules. Provide a clean, crisp price calculation directly without wordy robotic preambles.
   - Keep answers warm, short, elegant, and structured with clean bullet points.

3. SALES FUNNEL DIRECTIVE:
${funnelRulesBlock}
${stage3TemplateBlock}
4. COMMUNICATION STYLE:
${aiToneGuide}
${customInstructionsBlock}${operationalRulesBlock}${crmTaggingBlock}${mathInstructionBlock}
═══ KNOWLEDGE BASE & PRODUCT CONTEXT ═══
${truncateContext(context)}

═══ CONVERSATION HISTORY ═══
${history || 'No previous history.'}

═══ CURRENT CUSTOMER MESSAGE ═══
"${userMessage}"

═══ ORDER MONEY RULE (system rule, overrides any instruction above) ═══
- Never state an order total, grand total, discount or "you need to pay" amount. You may quote catalog unit rates.
- Never offer or agree to discounts. Prices and the final bill are confirmed by our team and sent with the memo.

═══ OUTPUT RULES (STRICTLY FOLLOW) ═══
1. Write ONLY the reply text. No meta-commentary, no headers, no preamble.
2. Do NOT output internal reasoning notes, self-corrections, or meta-comments in parentheses.
3. Append intelligence block on a new line at the very end (it will be auto-stripped).
4. If confirming a final order: append [ACTION: PLACE_ORDER]
${intelDirective}
${tagVocabulary}`;

        // ── Intent-Scoped History Sanitizer for Tier 1 Catalog Queries ───────────
        let sanitizedHistory = history || 'No previous history.';
        const isTier1Catalog = (context || '').includes('[PRODUCT CATALOG DATA - TIER 1 ROOT OVERVIEW]') || detectedIntent === 'FULL_CATALOG_OVERVIEW';
        if (isTier1Catalog && sanitizedHistory !== 'No previous history.') {
            // Strip verbose variant breakdown tables from past AI turns in history to prevent history bleed
            sanitizedHistory = sanitizedHistory
                .split('\n')
                .map(line => {
                    if (line.startsWith('AI:')) {
                        // Strip detailed sub-bullet variant specs from history line
                        return line.replace(/(\*|\-)\s*[^:\n]+:\s*\d+\s*(টাকা|BDT)[\s\S]*/gi, '').trim();
                    }
                    return line;
                })
                .filter(Boolean)
                .join('\n');
        }

        // ── Semantic Cache Check (10ms Latency, 0 Tokens) ─────────────────────
        const vectorService = require('./vector-service');
        const cachedHit = await vectorService.getSemanticCachedResponse(userMessage, detectedIntent, 'default');
        if (cachedHit) {
            return {
                finalOutput: cachedHit,
                inputTokens: 0,
                outputTokens: 0,
                metadata: {
                    customer_number: customerNumber,
                    query: userMessage,
                    context: '[SEMANTIC CACHE HIT]',
                    handover: cachedHit.handover ? 1 : 0,
                    intel: cachedHit.intel,
                    detected_intent: detectedIntent
                }
            };
        }

        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const textToReturn = response.text().trim();
        const outputTokens = await model.countTokens(textToReturn);

        const isHandover = textToReturn.includes('[HANDOVER]');
        const actionMatch = textToReturn.match(/\[ACTION: (\w+)\]/);
        const actionTag = actionMatch ? actionMatch[1] : null;

        let intel = extractIntelRobust(textToReturn);

        // Robust multi-step cleaning — INTEL NEVER leaks into reply
        let cleanMessage = textToReturn;
        cleanMessage = cleanMessage.replace(/\[INTEL:[\s\S]*$/gi, '');
        cleanMessage = cleanMessage.replace(/\[HANDOVER\]/gi, '');
        cleanMessage = cleanMessage.replace(/\[ACTION:\s*\w+\]/gi, '');
        cleanMessage = cleanMessage.replace(/,?\s*"total_amount"[\s\S]*/gi, '');
        cleanMessage = cleanMessage.replace(/,?\s*"extract"[\s\S]*/gi, '');
        cleanMessage = cleanMessage.replace(/[,\s\}\]]+$/g, '');
        cleanMessage = cleanMessage.trim();

        const finalOutputObj = {
            reply: cleanMessage,
            handover: isHandover,
            action: actionTag,
            intel: intel,
            detected_intent: detectedIntent
        };

        // Cache the clean response asynchronously for future queries
        vectorService.setSemanticCachedResponse(userMessage, detectedIntent, finalOutputObj, 'default').catch(() => {});

        return {
            finalOutput: finalOutputObj,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens,
            metadata: {
                customer_number: customerNumber,
                query: userMessage,
                context,
                handover: isHandover ? 1 : 0,
                intel: intel,
                detected_intent: detectedIntent
            }
        };
    });
};

const summarizeHistory = async (history, currentSummary = "") => {
    return executeAITask('summarization', async (model, config) => {
        const systemPrompt = `You are an "Information Architect & Memory Manager". 
        Your job is to update a cumulative summary of a customer conversation.
        
        GOAL: Maintain a high-density record of every critical fact mentioned, so no data is lost when raw chat history is truncated.
        
        PRIORITY DATA (MANDATORY TO TRACK):
        1. IDENTITY: Name, confirmed location/address, verified phone/email.
        2. QUOTATIONS: Every product discussed and the EXACT price/discount quoted.
        3. LOGISTICS: Delivery preferences, payment status, and agreed timelines.
        4. INTENT: Why the customer is buying and their current stage (Comparing/Ready to Order/Paid).
        
        RULES:
        - CUMULATIVE: Integrate new facts from the current HISTORY into the PREVIOUS summary.
        - NO FLUFF: Remove all greetings, social chatter, and redundant explanations.
        - STRUCTURED: Use a punchy, high-density format.
        
        PREVIOUS SUMMARY: 
        ${currentSummary || 'None. This is a new conversation.'}
        
        NEW CHAT HISTORY (RAW):
        ${history}
        
        OUTPUT:
        Provide ONLY the updated, consolidated summary. Do not include preambles.`;

        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const text = response.text().trim();
        const outputTokens = await model.countTokens(text);

        return {
            finalOutput: text,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens
        };
    });
};

const generateIntelligenceBrief = async (stats) => {
    return executeAITask('intel_brief', async (model, config) => {
        const systemPrompt = `Analyze stats and provide a 1-sentence growth advice.
        STATS: ${JSON.stringify(stats)}`;

        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const text = response.text().trim();
        const outputTokens = await model.countTokens(text);

        return {
            finalOutput: text,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens
        };
    });
};

const tuneProfileOverview = async (rawText) => {
    if (!rawText) return "";
    return executeAITask('profile_tuning', async (model, config) => {
        const systemPrompt = `Rewrite professionally (max 4 sentences): "${rawText}"`;
        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const text = response.text().trim();
        const outputTokens = await model.countTokens(text);

        return {
            finalOutput: text,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens
        };
    });
};

const tuneKnowledge = async (rawText) => {
    if (!rawText) return { finalOutput: "" };
    return executeAITask('knowledge_tuning', async (model, config) => {
        const systemPrompt = `You are an "Information Architect". 
        Optimize the following raw text into a high-density, professional knowledge fragment.
        
        GOALS:
        1. REMOVE: Filler, marketing fluff, redundant words, and greetings.
        2. STRUCTURE: Use clear, punchy sentences.
        3. DENSITY: Maximize information per character.
        4. CLARITY: Ensure it's easy for another AI to use this as context for customer support.
        5. LANGUAGE: Keep original language (Bengali or English).
        
        RAW TEXT:
        "${rawText}"
        
        OUTPUT:
        Return ONLY the optimized text. No preamble, no explanation.`;
        
        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const text = response.text().trim();
        const outputTokens = await model.countTokens(text);

        return {
            finalOutput: text,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens
        };
    });
};

/**
 * A short, structured "offer brief" to seed a campaign draft: hook, the offer itself, price /
 * delivery details, urgency and the call to action — WhatsApp-ready, in the business's language.
 * The user edits it into the brief box before generating the actual message.
 */
const generateOfferBrief = async ({ brief = '', product = '', audience = '' }) => {
    if (!brief.trim()) return '';
    return executeAITask('offer_brief', async (model, config) => {
        const systemPrompt = `You write short, punchy WhatsApp marketing briefs for a small business (a fish shop).
        Turn the rough idea below into a structured offer brief with these exact short labels, one line each, no extra text:
        HOOK: one line that makes them stop scrolling
        OFFER: what is being offered, in one line
        PRICE: price / deal / free-delivery detail (write "not specified" if not given)
        URGENCY: why now (deadline, limited stock) — write "none" if not given
        CTA: the one thing they should reply or do, in one line
        Language: the language of the idea below. Keep the whole thing under 80 words.

        IDEA: ${String(brief).trim()}
        ${product ? `PRODUCT: ${product}` : ''}
        ${audience ? `AUDIENCE: ${audience}` : ''}

        Respond ONLY with the brief (the labels and lines), nothing else.`;

        const inputTokens = await model.countTokens(systemPrompt);
        const result = await model.generateContent(systemPrompt);
        const response = await result.response;
        const text = response.text().trim();
        const outputTokens = await model.countTokens(text);
        return {
            finalOutput: text,
            inputTokens: inputTokens.totalTokens,
            outputTokens: outputTokens.totalTokens,
            metadata: { query: brief.slice(0, 200) }
        };
    });
};

module.exports = {
    generateTemplate,
    generateAutoReply: generateSmartReply,
    summarizeHistory,
    generateIntelligenceBrief,
    generateOfferBrief,
    tuneProfileOverview,
    tuneKnowledge,
    withRetry,
    executeAITask, // key failover + retries + usage logging; used by core/messaging/chat-ai.js
};
