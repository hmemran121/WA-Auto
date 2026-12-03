'use strict';
/**
 * AI usage log (ai_logs): one row per AI call, successful or failed, with the key / provider / model that
 * ran it and its tokens. logAIInteraction keeps the db.js name and { id } result (db.js re-exports it).
 * "Today" for quota purposes is the Pacific day: Google's free daily limits reset at Pacific midnight.
 */
const { one, many } = require('./base');

const trim = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));

const logAIInteraction = async (data, ctx) => {
    try {
        return await insertLog(data, ctx);
    } catch (err) {
        // The key was deleted while the call ran (foreign key): keep the row, key_label still names it
        if (err && err.code === '23503' && data.api_config_id) return insertLog({ ...data, api_config_id: null }, ctx);
        throw err;
    }
};

const insertLog = async (data, ctx) => {
    const intel = data.intel ? (typeof data.intel === 'string' ? data.intel : JSON.stringify(data.intel)) : null;
    const row = await one(
        `INSERT INTO ai_logs (
             customer_number, user_query, ai_response, context_used, confidence_score, is_handover, intel,
             api_config_id, purpose, input_tokens, output_tokens, total_tokens, cost, latency, detected_intent, tokens_saved,
             provider, model, key_label, status, error_kind, error_message)
         VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
         RETURNING id`,
        [
            trim(data.customer_number, 50), data.user_query ?? null, data.ai_response ?? null, data.context_used ?? null,
            data.confidence_score ?? 1.0, data.is_handover ? 1 : 0, intel,
            data.api_config_id ?? null, trim(data.purpose, 100), data.input_tokens ?? 0, data.output_tokens ?? 0,
            data.total_tokens ?? ((data.input_tokens || 0) + (data.output_tokens || 0)), data.cost ?? null, data.latency ?? null,
            trim(data.detected_intent || 'GENERAL', 100), data.tokens_saved || 0,
            trim(data.provider, 30), trim(data.model, 100), trim(data.key_label, 120), data.status === 'error' ? 'error' : 'ok',
            trim(data.error_kind, 20), trim(data.error_message, 2000),
        ],
        ctx,
    );
    return { id: row.id };
};

const DAY_PT = `(timezone('America/Los_Angeles', "timestamp"))::date`;
const TODAY_PT = `(timezone('America/Los_Angeles', now()))::date`;
const n = (v) => (v === null || v === undefined ? 0 : Number(v));
const num = (row, keys) => { for (const k of keys) row[k] = n(row[k]); return row; };
const COUNTS = ['calls', 'ok', 'failed', 'quota_errors', 'input_tokens', 'output_tokens', 'avg_latency_ms'];

/**
 * Totals and breakdowns for the last `days` days (1 = today, Pacific day). Costs are paid-tier estimates.
 */
const getUsageSummary = async ({ days = 7 } = {}, ctx) => {
    const d = Math.min(Math.max(parseInt(days, 10) || 7, 1), 365);
    const since = `${DAY_PT} > ${TODAY_PT} - $1::int`;
    const agg = `COUNT(*)::int AS calls,
        COUNT(*) FILTER (WHERE status = 'ok')::int AS ok,
        COUNT(*) FILTER (WHERE status = 'error')::int AS failed,
        COUNT(*) FILTER (WHERE error_kind = 'quota')::int AS quota_errors,
        COALESCE(SUM(input_tokens), 0)::bigint AS input_tokens,
        COALESCE(SUM(output_tokens), 0)::bigint AS output_tokens,
        ROUND(AVG(latency) FILTER (WHERE status = 'ok'))::int AS avg_latency_ms,
        SUM(cost)::float AS est_cost`;
    const [totals, byPurpose, byKey, byDay, today, errors] = await Promise.all([
        one(`SELECT ${agg} FROM ai_logs WHERE ${since}`, [d], ctx),
        many(`SELECT COALESCE(purpose, '-') AS purpose, ${agg} FROM ai_logs WHERE ${since} GROUP BY 1 ORDER BY calls DESC`, [d], ctx),
        many(`SELECT COALESCE(key_label, '-') AS key_label, provider, model, api_config_id, ${agg}, MAX("timestamp") AS last_at
              FROM ai_logs WHERE ${since} GROUP BY 1, 2, 3, 4 ORDER BY calls DESC`, [d], ctx),
        many(`SELECT to_char(${DAY_PT}, 'YYYY-MM-DD') AS day, ${agg} FROM ai_logs WHERE ${since} GROUP BY 1 ORDER BY 1`, [d], ctx),
        many(`SELECT COALESCE(model, '-') AS model, ${agg} FROM ai_logs WHERE ${DAY_PT} = ${TODAY_PT} GROUP BY 1 ORDER BY calls DESC`, [], ctx),
        many(`SELECT COALESCE(error_kind, 'other') AS error_kind, COUNT(*)::int AS count, MAX("timestamp") AS last_at
              FROM ai_logs WHERE status = 'error' AND ${since} GROUP BY 1 ORDER BY count DESC`, [d], ctx),
    ]);
    return {
        days: d,
        totals: num({ ...totals, est_cost: totals.est_cost }, COUNTS),
        byPurpose: byPurpose.map((r) => num(r, COUNTS)),
        byKey: byKey.map((r) => num(r, COUNTS)),
        byDay: byDay.map((r) => num(r, COUNTS)),
        todayByModel: today.map((r) => num(r, COUNTS)),
        errors,
    };
};

/** Recent calls, newest first, with optional filters; long texts are cut. */
const getRecentCalls = async ({ limit = 50, offset = 0, purpose = null, status = null, key = null, days = 30 } = {}, ctx) => {
    const params = [Math.min(Math.max(parseInt(days, 10) || 30, 1), 365)];
    const where = [`${DAY_PT} > ${TODAY_PT} - $1::int`];
    if (purpose) { params.push(purpose); where.push(`purpose = $${params.length}`); }
    if (status === 'ok' || status === 'error') { params.push(status); where.push(`status = $${params.length}`); }
    if (key) { params.push(key); where.push(`key_label = $${params.length}`); }
    const w = where.join(' AND ');
    const total = (await one(`SELECT COUNT(*)::int AS n FROM ai_logs WHERE ${w}`, params, ctx)).n;
    params.push(Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200), Math.max(parseInt(offset, 10) || 0, 0));
    const calls = await many(
        `SELECT id, "timestamp", purpose, status, error_kind, LEFT(error_message, 300) AS error_message, key_label, provider, model,
                input_tokens, output_tokens, total_tokens, cost::float AS est_cost, latency, customer_number,
                LEFT(user_query, 200) AS user_query, LEFT(ai_response, 300) AS ai_response
         FROM ai_logs WHERE ${w} ORDER BY "timestamp" DESC, id DESC LIMIT $${params.length - 1} OFFSET $${params.length}`,
        params,
        ctx,
    );
    return { calls, total };
};

module.exports = { logAIInteraction, getUsageSummary, getRecentCalls };
