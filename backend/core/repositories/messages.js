'use strict';
/**
 * Chat messages: store an incoming / sent message, chat history for the inbox, the message list, and the
 * conversation context for the AI. Ported from db.js in B-4.3 with the same names and result shapes
 * (db.js re-exports these; tests/integration/repo_messages.test.js pins them, quirks included).
 * Look-ups whose errors the adapter version ignored still treat an error as "not found".
 */
const fs = require('fs');
const path = require('path');
const { one, many, changes, query } = require('./base');
const { formatNumber } = require('../../utils/phoneFormatter');
const { looksLikeGroupKey } = require('../messaging/source-policy');
const customers = require('./customers');

const DEBUG_LOG = path.join(__dirname, '..', '..', 'debug.log');

/** The adapter's db.get / db.run callbacks ignored errors in these places. */
const quietly = async (fn) => { try { return await fn(); } catch (e) { return null; } };

/**
 * Stores a message (or returns the stored one for a known WhatsApp id). Empty messages, groups and
 * non-numbers are skipped; the customer is created on the way. A known id whose new status is 'read' or
 * 'delivered' gets that status (any different one, as today); a temporary offline send ('WA_SENT_...' or
 * no id) with the same text gets the real id. Resolves { id } | { id, status } | { id: null, skipped }.
 */
const addMessage = async (number, text, timestamp, status, type = 'sent', whatsappId = null, mediaPath = null,
    mediaType = null, reaction = null, quotedMsg = null, metadata = null, campaignId = null, ctx) => {
    const cleanNumber = formatNumber(number);
    const hasText = text && String(text).trim() !== '';
    const hasMedia = mediaPath && String(mediaPath).trim() !== '';
    if (!hasText && !hasMedia) return { id: null, skipped: true };
    if (looksLikeGroupKey(cleanNumber) || !/^\d{6,}$/.test(String(cleanNumber || ''))) return { id: null, skipped: true };

    try { await customers.syncCustomer(null, cleanNumber, ctx); } catch (e) { /* as before */ }

    if (whatsappId) {
        const existing = await quietly(() => one('SELECT id, status FROM messages WHERE whatsapp_id = $1', [whatsappId], ctx));
        if (existing) {
            if (status && status !== existing.status && (status === 'read' || status === 'delivered')) {
                await quietly(() => query('UPDATE messages SET status = $1 WHERE id = $2', [status, existing.id], ctx));
            }
            return existing;
        }
        if (!whatsappId.startsWith('WA_SENT_') && type === 'sent' && hasText) {
            const tempMatch = await quietly(() => one(
                `SELECT id, status FROM messages
                 WHERE number = $1 AND type = 'sent' AND text = $2 AND (whatsapp_id LIKE 'WA_SENT_%' OR whatsapp_id IS NULL)
                 ORDER BY id DESC LIMIT 1`,
                [cleanNumber, text],
                ctx,
            ));
            if (tempMatch) {
                await quietly(() => query('UPDATE messages SET whatsapp_id = $1, status = $2 WHERE id = $3', [whatsappId, status || tempMatch.status, tempMatch.id], ctx));
                return { id: tempMatch.id, status: status || tempMatch.status };
            }
        }
    }

    try {
        fs.appendFileSync(DEBUG_LOG, `[${new Date().toISOString()}][DB] addMessage: number = ${number}, campaignId = ${campaignId} \n`);
    } catch (e) { /* debug log only */ }

    const row = await one(
        `INSERT INTO messages (number, text, timestamp, status, type, whatsapp_id, media_path, media_type, reaction, quoted_msg_body, metadata, campaign_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) ON CONFLICT DO NOTHING RETURNING id`,
        [cleanNumber, text, timestamp, status, type, whatsappId, mediaPath, mediaType, reaction, quotedMsg, metadata, campaignId],
        ctx,
    );
    if (row && row.id) return { id: row.id };
    // Ignored as a duplicate: return the stored row's id
    const found = await quietly(() => one(
        'SELECT id FROM messages WHERE whatsapp_id = $1 OR (number = $2 AND timestamp = $3) ORDER BY id DESC LIMIT 1',
        [whatsappId, cleanNumber, timestamp],
        ctx,
    ));
    return { id: found?.id || null };
};

/** WhatsApp tick: 1 sent, 2 delivered, 3 read, 4 played, -1 failed (with the error to show). */
const withAck = (row) => {
    let ack = 1;
    if (row.status === 'played') ack = 4;
    else if (row.status === 'read') ack = 3;
    else if (row.status === 'delivered') ack = 2;
    else if (row.status === 'failed' || String(row.status || '').startsWith('error')) ack = -1;
    const sendError = ack === -1 ? ((row.metadata && row.metadata.error) || String(row.status || '').replace(/^error:\s*/, '') || null) : null;
    return { ...row, ack, sendError, whatsappId: row.whatsapp_id };
};

// contactName is quoted (PostgreSQL lower-cases bare aliases); quotedMsg is not (arrives as quotedmsg)
const CHAT_SELECT = `
    SELECT m.*, m.quoted_msg_body AS quotedMsg, COALESCE(c.name, ws.name) AS "contactName",
           sc.name AS sender_customer_name
    FROM messages m
    LEFT JOIN customers c ON m.number = c.number AND m.chat_kind = 'direct'
    LEFT JOIN wa_sources ws ON ws.chat_key = m.number AND m.chat_kind <> 'direct'
    LEFT JOIN customers sc ON sc.number = m.sender_number`;

/** The newest 500 visible messages (all chats). */
const getMessages = async (ctx) => (await many(
    `${CHAT_SELECT}
     WHERE wa_source_visible(m.chat_kind, m.number)
     ORDER BY m.id DESC LIMIT 500`,
    [],
    ctx,
)).map(withAck);

/**
 * Message list with filters; { data, total (string), page, limit }. Kept 1:1: the search term is wrapped
 * as '% term% ' (with spaces) and the contact name arrives as contactname.
 */
const getMessagesPaginated = async ({ page = 1, limit = 50, status, dateFrom, dateTo, search, campaignId, templateId, mediaType }, ctx) => {
    const params = [];
    const p = (v) => { params.push(v); return `$${params.length}`; };
    let where = ' WHERE 1 = 1';
    if (status) where += status === 'replied' ? " AND m.type = 'received'" : ` AND m.status = ${p(status)}`;
    if (dateFrom) where += ` AND m.timestamp >= ${p(dateFrom)}`;
    if (dateTo) where += ` AND m.timestamp <= ${p(dateTo)}`;
    if (campaignId) where += ` AND m.campaign_id = ${p(campaignId)}`;
    if (templateId) where += ` AND cp.template_id = ${p(templateId)}`;
    if (mediaType) {
        where += mediaType === 'text'
            ? " AND (m.media_type IS NULL OR m.media_type = 'chat' OR m.media_type = '')"
            : ` AND m.media_type = ${p(mediaType)}`;
    }
    if (search) {
        const term = `% ${search}% `;
        where += ` AND (m.number LIKE ${p(term)} OR m.text LIKE ${p(term)} OR c.name LIKE ${p(term)})`;
    }
    const from = `
        FROM messages m
        LEFT JOIN customers c ON m.number = c.number
        ${templateId ? 'INNER JOIN campaigns cp ON m.campaign_id = cp.id' : ''}`;

    const countRow = await one(`SELECT COUNT(m.id) AS total ${from}${where}`, params, ctx);
    // LIMIT / OFFSET are appended to the same parameter list after the count has run
    const data = await many(
        `SELECT m.*, m.quoted_msg_body AS quotedMsg, c.name AS contactName ${from}${where}
         ORDER BY m.id DESC LIMIT ${p(limit)} OFFSET ${p((page - 1) * limit)}`,
        params,
        ctx,
    );
    return { data, total: countRow.total, page: Number(page), limit: Number(limit) };
};

const isNumericId = (v) => !isNaN(Number(v)) && /^\d+$/.test(String(v).trim());

/**
 * One page of a chat, oldest first: the `limit` messages before lastMsgId (a message id or WhatsApp id),
 * or the newest ones. Empty rows are hidden and duplicates folded (after the limit, as today).
 */
const getChatHistory = async (number, lastMsgId = null, limit = 30, ctx) => {
    const cleanNumber = formatNumber(number);
    let anchorRow = null;
    if (lastMsgId) {
        anchorRow = isNumericId(lastMsgId)
            ? await quietly(() => one('SELECT id, timestamp FROM messages WHERE id = $1 OR whatsapp_id = $2 LIMIT 1', [Number(lastMsgId), String(lastMsgId)], ctx))
            : await quietly(() => one('SELECT id, timestamp FROM messages WHERE whatsapp_id = $1 LIMIT 1', [String(lastMsgId)], ctx));
    }

    const params = [cleanNumber];
    let sql = `${CHAT_SELECT}
        WHERE m.number = $1
          AND wa_source_visible(m.chat_kind, m.number)
          AND ((m.text IS NOT NULL AND TRIM(m.text) != '') OR (m.media_path IS NOT NULL AND TRIM(m.media_path) != ''))`;
    if (anchorRow && anchorRow.timestamp) {
        params.push(anchorRow.timestamp, anchorRow.id);
        sql += ' AND (m.timestamp < $2 OR (m.timestamp = $2 AND m.id < $3))';
    } else if (lastMsgId && isNumericId(lastMsgId)) {
        params.push(Number(lastMsgId));
        sql += ' AND m.id < $2';
    }
    params.push(limit);
    sql += ` ORDER BY m.timestamp DESC, m.id DESC LIMIT $${params.length}`;

    const mapped = (await many(sql, params, ctx))
        .map((row) => ({ ...withAck(row), media_path: row.media_path, media_type: row.media_type }))
        .reverse();

    // In-memory deduplication guard: no phantom duplicate bubbles
    const seen = new Set();
    const deduped = [];
    for (const m of mapped) {
        const timeSlot = m.timestamp ? Math.floor(new Date(m.timestamp).getTime() / 3000) : m.id;
        const key = m.whatsappId && !m.whatsappId.startsWith('WA_SENT_') ? m.whatsappId : `${m.number}_${m.type}_${m.text}_${timeSlot}`;
        if (!seen.has(key)) {
            seen.add(key);
            deduped.push(m);
        }
    }
    return deduped;
};

const updateMessageReaction = async (whatsappId, reaction, ctx) => ({
    changes: await changes('UPDATE messages SET reaction = $1 WHERE whatsapp_id = $2', [reaction, whatsappId], ctx),
});

const getMessageById = async (id, ctx) => one('SELECT * FROM messages WHERE id = $1', [id], ctx);

/** A message by its WhatsApp id; null when there is none. */
const getMessageByWhatsappId = async (whatsappId, ctx) => one('SELECT * FROM messages WHERE whatsapp_id = $1 LIMIT 1', [String(whatsappId)], ctx);

/**
 * The newest message of a chat with a real WhatsApp id (not a local 'WA_SENT_' placeholder) at or before a
 * time: { whatsapp_id, timestamp }, or null.
 */
const getLatestRealWhatsappIdBefore = async (number, timestamp, ctx) => one(
    `SELECT whatsapp_id, timestamp FROM messages
      WHERE number = $1 AND whatsapp_id IS NOT NULL AND whatsapp_id NOT LIKE 'WA_SENT_%' AND timestamp <= $2
      ORDER BY timestamp DESC, id DESC LIMIT 1`,
    [number, timestamp],
    ctx,
);

/**
 * A message's text for the AI: a voice-note transcript or photo description stored in metadata (by
 * core/messaging/chat-ai.js) is included, so later replies remember them. Rows without them are unchanged.
 */
const withMediaText = (m) => {
    const meta = m.metadata && typeof m.metadata === 'object' ? m.metadata : {};
    let text = m.text;
    if (meta.transcript && meta.transcript !== '[অস্পষ্ট]') text = text && String(text).trim() ? `${text} [voice: ${meta.transcript}]` : String(meta.transcript);
    if (meta.image_description) text = `[ছবি: ${meta.image_description}]${text && String(text).trim() ? ` ${text}` : ''}`;
    return { type: m.type, text };
};

// Only messages that really happened: failed sends and "Cancelled by User" campaign placeholders used to
// reach the AI as things "AI" had said.
const lastTexts = async (cleanNumber, limit, ctx) => (await many(
    `SELECT type, text, metadata FROM messages
      WHERE number = $1 AND type IN ('sent', 'received') AND coalesce(status, '') <> 'failed' AND coalesce(status, '') NOT LIKE 'error%'
      ORDER BY id DESC LIMIT $2`,
    [cleanNumber, limit],
    ctx,
)).reverse().map(withMediaText);

/** Short chat transcript for the AI: oldest first, AI lines trimmed to 140 characters without [INTEL ...]. */
const getConversationContext = async (number, limit = 10, ctx) => (await lastTexts(formatNumber(number), limit, ctx)).map((m) => {
    const cleanText = (m.text || '').replace(/\[INTEL:[\s\S]*$/gi, '').replace(/\s+/g, ' ').trim();
    const truncated = m.type === 'sent' && cleanText.length > 140 ? `${cleanText.slice(0, 137)}...` : cleanText;
    return `${m.type === 'received' ? 'Customer' : 'AI'}: ${truncated}`;
}).join('\n');

/** The stored long-memory summary plus the last messages: { fullContext, currentSummary, rawCount }. */
const getEnhancedConversationContext = async (number, messageLimit = 10, ctx) => {
    const cleanNumber = formatNumber(number);
    const customer = await one('SELECT ai_memory_summary FROM customers WHERE number = $1', [cleanNumber], ctx);
    const rows = await lastTexts(cleanNumber, messageLimit, ctx);
    const rawHistory = rows.map((m) => `${m.type === 'received' ? 'Customer' : 'AI'}: ${m.text}`).join('\n');
    const summary = customer?.ai_memory_summary ? `[PREVIOUS SUMMARY: ${customer.ai_memory_summary}]\n---\n` : '';
    return { fullContext: `${summary}${rawHistory}`, currentSummary: customer?.ai_memory_summary || '', rawCount: rows.length };
};

module.exports = {
    addMessage, getMessages, getMessagesPaginated, getChatHistory, updateMessageReaction, getMessageById,
    getMessageByWhatsappId, getLatestRealWhatsappIdBefore,
    getConversationContext, getEnhancedConversationContext,
};
