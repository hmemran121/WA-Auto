'use strict';
/**
 * Analytics (B-4.3): AI-log reports for the AI Control / AI Config pages and today's campaign-send count
 * for the daily anti-ban quota. Ported 1:1 from db.js (same names, same result shapes; db.js re-exports).
 * PostgreSQL returns COUNT / SUM of integers as strings and AVG / numeric as numbers: callers rely on
 * those shapes today, so nothing is converted here.
 */
const { one, many } = require('./base');

/** Campaign sends since local midnight. Replies to customers and failed sends do not use up the quota. */
const getDailySentCount = async () => {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const row = await one(
        `SELECT COUNT(*) AS count FROM messages
          WHERE type = 'sent' AND campaign_id IS NOT NULL AND coalesce(status, '') <> 'failed' AND coalesce(status, '') NOT LIKE 'error%'
            AND timestamp >= $1`,
        [today.toISOString()],
    );
    return Number(row?.count) || 0;
};

const getAIIntentAnalytics = () => many(
    `SELECT detected_intent, COUNT(*) AS count, SUM(tokens_saved) AS total_tokens_saved, AVG(total_tokens) AS avg_tokens
       FROM ai_logs
      WHERE detected_intent IS NOT NULL
      GROUP BY detected_intent
      ORDER BY count DESC`,
);

/** The total is best effort: a failed count gives 0, as before. */
const countOrZero = async (sql, params) => {
    try {
        return (await one(sql, params))?.total || 0;
    } catch {
        return 0;
    }
};

const getAILogs = async (limit = 50, offset = 0) => {
    const logs = await many(
        `SELECT l.*, c.name AS api_name, c.model AS api_model
           FROM ai_logs l
           LEFT JOIN ai_api_configs c ON l.api_config_id = c.id
          ORDER BY l.timestamp DESC
          LIMIT $1 OFFSET $2`,
        [limit, offset],
    );
    return { logs, total: await countOrZero('SELECT COUNT(*) AS total FROM ai_logs') };
};

const getAIConfigLogs = async (configId, limit = 50, offset = 0) => {
    const logs = await many(
        `SELECT l.*, c.name AS api_name
           FROM ai_logs l
           JOIN ai_api_configs c ON l.api_config_id = c.id
          WHERE l.api_config_id = $1
          ORDER BY l.timestamp DESC
          LIMIT $2 OFFSET $3`,
        [configId, limit, offset],
    );
    return { logs, total: await countOrZero('SELECT COUNT(*) AS total FROM ai_logs WHERE api_config_id = $1', [configId]) };
};

/** Per day for the last `days` days (from midnight `days` days ago), oldest first. */
const getAIUsageStats = (days = 7) => many(
    `SELECT DATE(timestamp) AS date, SUM(total_tokens) AS total_tokens, SUM(cost) AS total_cost, COUNT(*) AS request_count
       FROM ai_logs
      WHERE timestamp > (CURRENT_DATE + CAST($1 AS INTERVAL))
      GROUP BY DATE(timestamp)
      ORDER BY date ASC`,
    [`-${days} days`],
);

const getAIConfigStats = () => many(
    `SELECT c.id, c.name, c.model, c.status,
            COUNT(l.id) AS total_requests, SUM(l.total_tokens) AS total_tokens, SUM(l.cost) AS total_cost
       FROM ai_api_configs c
       LEFT JOIN ai_logs l ON c.id = l.api_config_id
      GROUP BY c.id`,
);

/** Each part is best effort: a failed query gives its empty value, as before. */
const orElse = async (fn, fallback) => {
    try {
        return await fn();
    } catch {
        return fallback;
    }
};

const getAIAnalytics = async () => {
    const stats = {};
    stats.total_replies = await orElse(async () => (await one('SELECT COUNT(*) AS count FROM ai_logs'))?.count || 0, 0);
    stats.handovers = await orElse(async () => (await one('SELECT COUNT(*) AS count FROM ai_logs WHERE is_handover = 1'))?.count || 0, 0);
    stats.avg_confidence = await orElse(
        async () => (await one('SELECT AVG(confidence_score) AS avg FROM ai_logs WHERE confidence_score > 0'))?.avg || 0,
        0,
    );
    stats.daily_trends = await orElse(() => many(
        `SELECT TO_CHAR(timestamp, 'YYYY-MM-DD') AS day, COUNT(*) AS total,
                SUM(CASE WHEN is_handover = 1 THEN 1 ELSE 0 END) AS handovers
           FROM ai_logs
          WHERE timestamp > (NOW() - INTERVAL '7 days')
          GROUP BY day
          ORDER BY day ASC`,
    ), []);
    stats.top_knowledge = await orElse(() => many(
        `SELECT id, title, usage_count, type, last_used_at
           FROM knowledge_documents
          WHERE usage_count > 0
          ORDER BY usage_count DESC
          LIMIT 5`,
    ), []);
    return stats;
};

module.exports = {
    getDailySentCount,
    getAIIntentAnalytics,
    getAILogs,
    getAIConfigLogs,
    getAIUsageStats,
    getAIConfigStats,
    getAIAnalytics,
};
