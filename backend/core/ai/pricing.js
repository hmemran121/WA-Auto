'use strict';
/**
 * Estimated PAID-tier prices per 1M tokens (USD), to show what the AI use would cost once billing is on.
 * On a free tier the real cost is 0. Unknown models resolve null (no estimate rather than a wrong one).
 * Update when providers change prices.
 */
const PRICES = {
    'gemini-2.5-flash-lite': { input: 0.10, output: 0.40 },
    'gemini-2.5-flash': { input: 0.30, output: 2.50 },
    'gemini-2.5-pro': { input: 1.25, output: 10.0 },
    'gemini-2.0-flash': { input: 0.10, output: 0.40 },
    'gemini-2.0-flash-lite': { input: 0.075, output: 0.30 },
    'gemini-1.5-flash': { input: 0.075, output: 0.30 },
    'openai/gpt-4o-mini': { input: 0.15, output: 0.60 },
    'gpt-4o-mini': { input: 0.15, output: 0.60 },
    'llama-3.3-70b-versatile': { input: 0.59, output: 0.79 },
    'llama-3.1-8b-instant': { input: 0.05, output: 0.08 },
};
const FREE_MODEL = /^gemma-|:free$/i; // hosted Gemma and OpenRouter ":free" models cost nothing

/** Estimated cost in USD, 0 for free models, null when the model is unknown. */
const estimateCost = (model, inputTokens = 0, outputTokens = 0) => {
    const m = String(model || '');
    if (FREE_MODEL.test(m)) return 0;
    const p = PRICES[m];
    if (!p) return null;
    return ((inputTokens || 0) / 1e6) * p.input + ((outputTokens || 0) / 1e6) * p.output;
};

module.exports = { PRICES, estimateCost };
