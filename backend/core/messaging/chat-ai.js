/**
 * chat-ai.js — AI help for staff inside a chat (message-section Phase 3). Everything is ON DEMAND
 * (a staff member presses a button), so nothing costs tokens unless someone asks for it.
 *
 *  - suggestReplies: 3 short reply drafts in the chat's language; staff pick one and edit before
 *    sending. Facts (prices, stock, delivery) only from the business context, never invented.
 *  - summarize: a few bullet points about the chat; stored on the conversation.
 *  - transcribe: voice note -> text (Gemini reads audio directly), stored in the message metadata.
 *  - extractOrder: items / quantities / address from the recent chat -> an `ai_draft` order through
 *    the existing Phase B-3 rules (catalog prices, no AI money, staff confirm).
 *
 * All calls go through ai-service.executeAITask (key failover, retries, usage + cost logging).
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { query } = require('../database/db-pg');
const aiService = require('../../ai-service');

const HISTORY_FOR_SUGGEST = 20;
const HISTORY_FOR_SUMMARY = 80;
const HISTORY_FOR_ORDER = 30;
const MAX_AUDIO_BYTES = 10 * 1024 * 1024;

class ChatAiError extends Error {
    constructor(message, status = 400) { super(message); this.status = status; }
}

/** Last N messages of a chat, oldest first, as "Customer: …" / "Staff: …" lines. */
const chatTranscript = async (chatKey, limit) => {
    const { rows } = await query(
        `SELECT type, text, media_type, metadata, timestamp FROM messages
          WHERE number = $1 ORDER BY timestamp DESC NULLS LAST, id DESC LIMIT $2`,
        [String(chatKey), limit]
    );
    return rows.reverse().map((m) => {
        const who = m.type === 'received' ? 'Customer' : 'Staff';
        const meta = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
        let body = String(m.text || '').replace(/\[INTEL:[\s\S]*$/gi, '').replace(/\s+/g, ' ').trim();
        if (meta.transcript) body = `${body ? `${body} ` : ''}[voice: ${String(meta.transcript).slice(0, 500)}]`;
        if (!body && m.media_type) body = `[${String(m.media_type).split('/')[0]}]`;
        return body ? `${who}: ${body.slice(0, 600)}` : null;
    }).filter(Boolean).join('\n');
};

const usage = (result) => {
    const u = (result && result.response && result.response.usageMetadata) || {};
    return { inputTokens: u.promptTokenCount || 0, outputTokens: u.candidatesTokenCount || 0 };
};

/** Parses the first JSON value in a model answer (it may wrap it in ```json fences). */
const parseJson = (text) => {
    const t = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '');
    try { return JSON.parse(t); } catch (e) { /* fall through */ }
    const start = t.search(/[[{]/);
    if (start === -1) return null;
    for (let end = t.length; end > start; end -= 1) {
        try { return JSON.parse(t.slice(start, end)); } catch (e) { /* shrink */ }
    }
    return null;
};

// ── Reply suggestions ──────────────────────────────────────────────────────────────────────
const suggestReplies = async ({ chatKey, businessContext = '', businessName = '' }) => {
    const transcript = await chatTranscript(chatKey, HISTORY_FOR_SUGGEST);
    if (!transcript) throw new ChatAiError('This chat has no messages yet');
    return aiService.executeAITask('chat_suggest', async (model) => {
        const prompt = `You help a staff member of "${businessName || 'our shop'}" reply to a WhatsApp customer.
Write exactly 3 different short replies the staff member could send next (each under 400 characters).
Rules:
- Same language and script as the customer (Bangla stays Bangla, Banglish stays Banglish, English stays English).
- Polite, warm and natural; no greeting if the conversation is already going.
- Use facts (prices, stock, delivery, policies) ONLY from BUSINESS CONTEXT. If a fact is missing, ask or say you will check; never invent numbers.
- Variety: e.g. one direct answer, one asking a clarifying question, one moving toward an order.
Return ONLY a JSON array of 3 strings.

BUSINESS CONTEXT:
${String(businessContext || 'none').slice(0, 12000)}

CHAT (oldest first):
${transcript}`;
        const result = await model.generateContent(prompt);
        const text = result.response.text();
        const parsed = parseJson(text);
        const list = (Array.isArray(parsed) ? parsed : [])
            .map((s) => String(typeof s === 'object' && s ? s.text || s.reply || '' : s || '').trim())
            .filter(Boolean).slice(0, 3);
        return { finalOutput: list, ...usage(result), metadata: { customer_number: chatKey, query: 'chat_suggest' } };
    });
};

// ── Summary ────────────────────────────────────────────────────────────────────────────────
const summarize = async ({ chatKey }) => {
    const transcript = await chatTranscript(chatKey, HISTORY_FOR_SUMMARY);
    if (!transcript) throw new ChatAiError('This chat has no messages yet');
    const summary = await aiService.executeAITask('chat_summary', async (model) => {
        const prompt = `Summarise this WhatsApp sales chat for a staff member who is taking it over.
Write in Bangla. 3 to 6 short bullet points ("• "), most important first:
who the customer is, what they want, products/quantities and prices already quoted, order/payment/delivery status,
and what is still open (what the staff member should do next). No greetings, no filler.

CHAT (oldest first):
${transcript}`;
        const result = await model.generateContent(prompt);
        return { finalOutput: result.response.text().trim(), ...usage(result), metadata: { customer_number: chatKey, query: 'chat_summary' } };
    });
    const { rows } = await query(
        `UPDATE conversations SET ai_summary = $2, ai_summary_at = NOW() WHERE chat_key = $1 RETURNING ai_summary_at`,
        [String(chatKey), summary]
    );
    return { summary, at: rows[0] ? rows[0].ai_summary_at : new Date().toISOString() };
};

// ── Voice note -> text ─────────────────────────────────────────────────────────────────────
const transcribe = async ({ messageId, uploadsDir }) => {
    const { rows } = await query('SELECT id, number, media_path, media_type, metadata FROM messages WHERE id = $1', [messageId]);
    const msg = rows[0];
    if (!msg) throw new ChatAiError('Message not found', 404);
    const meta = msg.metadata && typeof msg.metadata === 'object' ? msg.metadata : {};
    if (meta.transcript) return { id: msg.id, number: msg.number, transcript: meta.transcript, cached: true };
    if (!msg.media_path || !String(msg.media_type || '').startsWith('audio/')) throw new ChatAiError('This message is not a voice note');

    const file = path.resolve(uploadsDir, path.basename(String(msg.media_path))); // basename: never a path from the DB
    let data;
    try { data = await fs.promises.readFile(file); } catch (e) { throw new ChatAiError('The audio file is missing; download the media first', 422); }
    if (data.length > MAX_AUDIO_BYTES) throw new ChatAiError('The voice note is too long to transcribe', 422);
    const mimeType = String(msg.media_type).split(';')[0].trim() || 'audio/ogg';

    const transcript = await aiService.executeAITask('voice_transcribe', async (model) => {
        const result = await model.generateContent([
            { inlineData: { data: data.toString('base64'), mimeType } },
            { text: 'Transcribe this WhatsApp voice note exactly as spoken, in the original language and script (Bangla in Bangla script). Do not translate or summarise. If nothing can be understood, answer exactly: [অস্পষ্ট]. Return only the transcript.' },
        ]);
        return { finalOutput: result.response.text().trim(), ...usage(result), metadata: { customer_number: msg.number, query: 'voice_transcribe' } };
    });
    await query(
        `UPDATE messages SET metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('transcript', $2::text) WHERE id = $1`,
        [msg.id, transcript]
    );
    return { id: msg.id, number: msg.number, transcript, cached: false };
};

// ── Order draft from the chat ──────────────────────────────────────────────────────────────
const extractOrder = async ({ chatKey }) => {
    const transcript = await chatTranscript(chatKey, HISTORY_FOR_ORDER);
    if (!transcript) throw new ChatAiError('This chat has no messages yet');
    return aiService.executeAITask('chat_order_extract', async (model) => {
        const prompt = `From this WhatsApp chat, extract what the CUSTOMER wants to order now (the latest request; ignore orders that were already completed).
Return ONLY JSON: {"items":[{"name":"product as the customer said it","qty":number or text,"unit":"kg|g|pcs|…","variant":"optional"}],"address":"delivery address or null","name":"customer name or null"}.
Never include prices, totals, discounts or delivery charges. If there is no order request, return {"items":[]}.

CHAT (oldest first):
${transcript}`;
        const result = await model.generateContent(prompt);
        const parsed = parseJson(result.response.text()) || {};
        const out = {
            items: Array.isArray(parsed.items) ? parsed.items.slice(0, 50) : [],
            address: parsed.address ? String(parsed.address).slice(0, 500) : null,
            name: parsed.name ? String(parsed.name).slice(0, 100) : null,
        };
        return { finalOutput: out, ...usage(result), metadata: { customer_number: chatKey, query: 'chat_order_extract' } };
    });
};

module.exports = { ChatAiError, chatTranscript, parseJson, suggestReplies, summarize, transcribe, extractOrder };
