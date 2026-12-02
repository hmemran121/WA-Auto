'use strict';
/**
 * Message templates and template analytics. Ported from db.js in B-4.3 with the same names and result
 * shapes (db.js re-exports these; tests/integration/repo_templates.test.js pins them):
 *   - COUNT / SUM come back as strings (PostgreSQL bigint), DATE() as a JS Date, as before
 *   - the adapter's `strftime('%H', ts)` is TO_CHAR(ts, 'HH24'); `datetime('now', '-1 day')` is
 *     now() - interval '1 day'; the implicit `RETURNING id` is written out
 */
const { one, many, changes, query } = require('./base');
const { parseJson } = require('../../utils/json');

/** $1, $2, ... for `IN (...)` lists, starting after `offset` parameters. */
const placeholders = (n, offset = 0) => Array.from({ length: n }, (_, i) => `$${offset + i + 1}`).join(',');

/**
 * Several attachments are stored as a JSON array in media_path; readers get them as `attachments`
 * and, for older clients, the first one as media_path / media_type. A plain path stays one attachment.
 */
const withAttachments = (row) => {
    let mediaPath = row.media_path;
    let mediaType = row.media_type;
    let attachments = [];
    if (row.media_path) {
        try {
            const parsed = JSON.parse(row.media_path);
            if (Array.isArray(parsed)) {
                attachments = parsed;
                if (parsed.length > 0) {
                    mediaPath = parsed[0].url;
                    mediaType = parsed[0].type;
                }
            } else {
                attachments = [{ url: row.media_path, type: row.media_type }];
            }
        } catch (e) {
            attachments = [{ url: row.media_path, type: row.media_type }];
        }
    }
    return { ...row, media_path: mediaPath, media_type: mediaType, attachments };
};

// ── Templates ────────────────────────────────────────────────────────────────────────────────

const getTemplates = async (ctx) => (await many('SELECT * FROM templates ORDER BY created_at DESC', [], ctx)).map(withAttachments);

const getTemplateById = async (id, ctx) => {
    const row = await one('SELECT * FROM templates WHERE id = $1', [id], ctx);
    return row ? withAttachments(row) : null;
};

const addTemplate = async (title, content, category = 'General', media_path = null, media_type = null, attachments = null, ctx) => {
    const finalMediaPath = attachments && Array.isArray(attachments) && attachments.length > 0 ? JSON.stringify(attachments) : media_path;
    const row = await one(
        'INSERT INTO templates (title, content, category, media_path, media_type) VALUES ($1, $2, $3, $4, $5) RETURNING id',
        [title, content, category, finalMediaPath, media_type],
        ctx,
    );
    return { id: row ? row.id : null };
};

/** An attachments array (even empty) replaces media_path: [] clears the media. */
const updateTemplate = async (id, title, content, category, media_path, media_type, attachments = null, ctx) => {
    let finalMediaPath = media_path;
    if (attachments && Array.isArray(attachments)) finalMediaPath = attachments.length > 0 ? JSON.stringify(attachments) : null;
    await query(
        'UPDATE templates SET title = $1, content = $2, category = $3, media_path = $4, media_type = $5 WHERE id = $6',
        [title, content, category, finalMediaPath, media_type, id],
        ctx,
    );
    return { success: true };
};

const deleteTemplate = async (id, ctx) => {
    await query('DELETE FROM templates WHERE id = $1', [id], ctx);
    return { success: true };
};

const incrementTemplateUsage = async (id, ctx) => ({
    changes: await changes('UPDATE templates SET usage_count = usage_count + 1 WHERE id = $1', [id], ctx),
});

const toggleTemplatePin = async (id, pinStatus, ctx) => ({
    success: true,
    changes: await changes('UPDATE templates SET is_pinned = $1 WHERE id = $2', [pinStatus ? 1 : 0, id], ctx),
});

// ── Template analytics (one row per template send) ───────────────────────────────────────────

const addTemplateAnalytic = async (templateId, messageId, whatsappId, ctx) => {
    const row = await one(
        'INSERT INTO template_analytics (template_id, message_id, whatsapp_id) VALUES ($1, $2, $3) RETURNING id',
        [templateId, messageId, whatsappId],
        ctx,
    );
    return { id: row ? row.id : null };
};

const updateTemplateAnalyticStatus = async (whatsappId, status, ctx) => ({
    changes: await changes('UPDATE template_analytics SET status = $1 WHERE whatsapp_id = $2', [status, whatsappId], ctx),
});

/** A customer's message marks the newest unanswered template send to them in the last 24 h as answered. */
const recordTemplateResponse = async (number, ctx) => ({
    changes: await changes(
        `UPDATE template_analytics
         SET responded = 1
         WHERE whatsapp_id IN (
             SELECT ta.whatsapp_id
             FROM template_analytics ta
             JOIN messages m ON ta.message_id = m.id
             WHERE m.number = $1 AND ta.responded = 0 AND ta.timestamp > (now() - interval '1 day')
             ORDER BY ta.timestamp DESC LIMIT 1
         )`,
        [number],
        ctx,
    ),
});

/** Appends `AND col >= $n` / `AND col <= $n` for the optional date range. */
const dateRange = (col, startDate, endDate, params) => {
    let sql = '';
    if (startDate) { params.push(startDate); sql += ` AND ${col} >= $${params.length}`; }
    if (endDate) { params.push(endDate); sql += ` AND ${col} <= $${params.length}`; }
    return sql;
};

const getPeakHourAnalytics = async (templateId = null, startDate = null, endDate = null, ctx) => {
    const params = [];
    let sql = `
        SELECT
            TO_CHAR(timestamp, 'HH24') AS hour,
            COUNT(id) AS total_sent,
            SUM(CASE WHEN status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN status = 'read' THEN 1 ELSE 0 END) AS read,
            SUM(responded) AS responses
        FROM template_analytics
        WHERE timestamp IS NOT NULL`;
    if (templateId) { params.push(templateId); sql += ` AND template_id = $${params.length}`; }
    sql += dateRange('timestamp', startDate, endDate, params);
    sql += ' GROUP BY hour ORDER BY hour ASC';
    return many(sql, params, ctx);
};

const getMediaPerformanceAnalytics = async (startDate = null, endDate = null, ctx) => {
    const params = [];
    const sql = `
        SELECT
            m.media_type,
            COUNT(ta.id) AS total_sent,
            SUM(CASE WHEN ta.status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN ta.status = 'read' THEN 1 ELSE 0 END) AS read,
            SUM(ta.responded) AS responses
        FROM template_analytics ta
        JOIN messages m ON ta.message_id = m.id
        WHERE 1 = 1${dateRange('ta.timestamp', startDate, endDate, params)}
        GROUP BY m.media_type`;
    return (await many(sql, params, ctx)).map((r) => ({
        media_type: r.media_type || 'text',
        total_sent: r.total_sent,
        delivered: r.delivered,
        read: r.read,
        responses: r.responses,
    }));
};

/**
 * Per customer tag (tags are a JSON array; none = 'Untagged'). Kept 1:1 with db.js: the counts are
 * strings, so `+=` concatenates them (e.g. '0' + '2' = '02'); see docs/plan/followups.md.
 */
const getAudiencePerformanceAnalytics = async (startDate = null, endDate = null, ctx) => {
    const params = [];
    const sql = `
        SELECT
            c.tags,
            COUNT(ta.id) AS total_sent,
            SUM(CASE WHEN ta.status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN ta.status = 'read' THEN 1 ELSE 0 END) AS read,
            SUM(ta.responded) AS responses
        FROM template_analytics ta
        JOIN messages m ON ta.message_id = m.id
        JOIN customers c ON m.number = c.number
        WHERE 1 = 1${dateRange('ta.timestamp', startDate, endDate, params)}
        GROUP BY c.tags`;
    const tagMap = {};
    for (const row of await many(sql, params, ctx)) {
        let tags = [];
        try { tags = parseJson(row.tags, []); } catch (e) { /* invalid JSON text: Untagged */ }
        if (!Array.isArray(tags)) tags = [];
        if (tags.length === 0) tags = ['Untagged'];
        for (const tag of tags) {
            if (!tagMap[tag]) tagMap[tag] = { tag, total_sent: 0, delivered: 0, read: 0, responses: 0 };
            tagMap[tag].total_sent += row.total_sent;
            tagMap[tag].delivered += row.delivered;
            tagMap[tag].read += row.read;
            tagMap[tag].responses += row.responses;
        }
    }
    return Object.values(tagMap);
};

const getTemplateAnalytics = async (templateId = null, startDate = null, endDate = null, ctx) => {
    const params = [];
    const conditions = [];
    if (templateId) { params.push(templateId); conditions.push(`t.id = $${params.length}`); }
    if (startDate) { params.push(startDate); conditions.push(`ta.timestamp >= $${params.length}`); }
    if (endDate) { params.push(endDate); conditions.push(`ta.timestamp <= $${params.length}`); }
    const sql = `
        SELECT
            t.id, t.title, t.category,
            COUNT(ta.id) AS total_sent,
            SUM(CASE WHEN ta.status IN ('delivered', 'read') THEN 1 ELSE 0 END) AS delivered,
            SUM(CASE WHEN ta.status = 'read' THEN 1 ELSE 0 END) AS read,
            SUM(ta.responded) AS responses
        FROM templates t
        LEFT JOIN template_analytics ta ON t.id = ta.template_id
        ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
        GROUP BY t.id`;
    return many(sql, params, ctx);
};

const getTemplateInteractionDetails = async (templateId, ctx) => many(
    `SELECT ta.whatsapp_id, ta.status, ta.responded, ta.timestamp, m.number, c.name AS contact_name
     FROM template_analytics ta
     JOIN messages m ON ta.message_id = m.id
     LEFT JOIN customers c ON m.number = c.number
     WHERE ta.template_id = $1
     ORDER BY ta.timestamp DESC`,
    [templateId],
    ctx,
);

// ── Smart bulk delete ───────────────────────────────────────────────────────────────────────

const STATUS_CONDITIONS = {
    not_read: "AND ta.status != 'read'",
    not_delivered: "AND ta.status = 'sent'",
    not_replied: 'AND ta.responded = 0',
}; // 'all' (or anything else) = no extra condition

/**
 * Template sends that "delete for everyone" may target.
 * @param {number[]} templateIds which campaigns to look in
 * @param {string} statusFilter 'not_read' | 'not_delivered' | 'not_replied' | 'all'
 * @param {string[]} numberFilter optional phone numbers (empty = all)
 */
const getDeleteCandidates = async (templateIds, statusFilter, numberFilter = [], ctx) => {
    if (!templateIds || templateIds.length === 0) return [];
    const params = [...templateIds];
    let numberCondition = '';
    if (numberFilter && numberFilter.length > 0) {
        numberCondition = `AND m.number IN (${placeholders(numberFilter.length, params.length)})`;
        params.push(...numberFilter);
    }
    return many(
        `SELECT
             ta.whatsapp_id, ta.status, ta.responded, m.number, m.text AS message_preview, m.id AS message_id,
             c.name AS contact_name, t.title AS template_title
         FROM template_analytics ta
         JOIN messages m ON ta.message_id = m.id
         LEFT JOIN customers c ON m.number = c.number
         JOIN templates t ON ta.template_id = t.id
         WHERE ta.template_id IN (${placeholders(templateIds.length)})
           AND ta.whatsapp_id IS NOT NULL
           ${STATUS_CONDITIONS[statusFilter] || ''}
           ${numberCondition}
         ORDER BY ta.timestamp DESC`,
        params,
        ctx,
    );
};

/** Recipients grouped by template and send date, for the "Campaign Date Chooser" (newest date first). */
const getTemplateSendGroups = async (templateIds, ctx) => {
    if (!templateIds || templateIds.length === 0) return [];
    const rows = await many(
        `SELECT
             ta.template_id, t.title AS template_title, DATE(ta.timestamp) AS send_date,
             ta.timestamp AS full_timestamp, m.number, ta.whatsapp_id, c.name AS contact_name
         FROM template_analytics ta
         JOIN messages m ON ta.message_id = m.id
         JOIN templates t ON ta.template_id = t.id
         LEFT JOIN customers c ON m.number = c.number
         WHERE ta.template_id IN (${placeholders(templateIds.length)})
           AND ta.whatsapp_id IS NOT NULL
         ORDER BY ta.timestamp DESC`,
        templateIds,
        ctx,
    );
    const grouped = {};
    for (const row of rows) {
        const tid = row.template_id;
        if (!grouped[tid]) grouped[tid] = { templateId: tid, templateTitle: row.template_title, dates: {} };
        const sd = row.send_date;
        if (!grouped[tid].dates[sd]) grouped[tid].dates[sd] = { sendDate: sd, recipients: [] };
        grouped[tid].dates[sd].recipients.push({ number: row.number, name: row.contact_name || null, whatsappId: row.whatsapp_id });
    }
    return Object.values(grouped).map((tpl) => ({
        templateId: tpl.templateId,
        templateTitle: tpl.templateTitle,
        sendGroups: Object.values(tpl.dates).sort((a, b) => new Date(b.sendDate) - new Date(a.sendDate)),
    }));
};

module.exports = {
    getTemplates, getTemplateById, addTemplate, updateTemplate, deleteTemplate, incrementTemplateUsage, toggleTemplatePin,
    addTemplateAnalytic, updateTemplateAnalyticStatus, recordTemplateResponse,
    getPeakHourAnalytics, getMediaPerformanceAnalytics, getAudiencePerformanceAnalytics, getTemplateAnalytics,
    getTemplateInteractionDetails, getDeleteCandidates, getTemplateSendGroups,
};
