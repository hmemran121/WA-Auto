'use strict';
/**
 * AI providers for the key pool (2026-12-03). Every key becomes a "model" with the same small interface the
 * code already uses with Gemini: generateContent(input) -> { response: { text(), usageMetadata } } and
 * countTokens(input) -> { totalTokens }. input is a prompt string or an array of parts
 * ({ text } | { inlineData: { mimeType, data(base64) } }).
 *
 *   google  Google Gemini / Gemma through @google/generative-ai
 *   openai  any OpenAI-compatible API (Groq, GitHub Models, OpenRouter, Mistral, Cerebras, custom):
 *           POST {base_url}/chat/completions; images as data URLs; audio through
 *           POST {base_url}/audio/transcriptions when the model is a Whisper model
 *
 * Errors are classified for the pool: quota (rest the key until its quota returns), auth (disable),
 * transient (short rest), model (the model is not available for this key: disable until the owner changes it),
 * unsupported (this key cannot read this input: skipped, no penalty), other.
 */
const { GoogleGenerativeAI } = require('@google/generative-ai');

const PROVIDERS = Object.freeze({
    google: { label: 'Google Gemini', kind: 'google', baseUrl: null, defaultModel: 'gemini-3.5-flash-lite', capabilities: ['text', 'image', 'audio'], keyUrl: 'https://aistudio.google.com/apikey' }, // 2.5 is closed to new projects (2026-12)
    groq: { label: 'Groq', kind: 'openai', baseUrl: 'https://api.groq.com/openai/v1', defaultModel: 'llama-3.3-70b-versatile', capabilities: ['text'], keyUrl: 'https://console.groq.com/keys' },
    github: { label: 'GitHub Models', kind: 'openai', baseUrl: 'https://models.github.ai/inference', defaultModel: 'openai/gpt-4o-mini', capabilities: ['text', 'image'], keyUrl: 'https://github.com/settings/personal-access-tokens' },
    openrouter: { label: 'OpenRouter', kind: 'openai', baseUrl: 'https://openrouter.ai/api/v1', defaultModel: 'meta-llama/llama-3.3-70b-instruct:free', capabilities: ['text'], keyUrl: 'https://openrouter.ai/keys' },
    mistral: { label: 'Mistral', kind: 'openai', baseUrl: 'https://api.mistral.ai/v1', defaultModel: 'mistral-small-latest', capabilities: ['text'], keyUrl: 'https://console.mistral.ai/api-keys' },
    cerebras: { label: 'Cerebras', kind: 'openai', baseUrl: 'https://api.cerebras.ai/v1', defaultModel: 'llama3.1-8b', capabilities: ['text'], keyUrl: 'https://cloud.cerebras.ai' },
    custom: { label: 'Custom (OpenAI-compatible)', kind: 'openai', baseUrl: '', defaultModel: '', capabilities: ['text'], keyUrl: null },
});
const CAPABILITIES = ['text', 'image', 'audio'];
const REQUEST_TIMEOUT_MS = 60 * 1000;

class AIProviderError extends Error {
    constructor(message, { status = null, kind = 'other', retryAfterSec = null } = {}) {
        super(message);
        this.status = status;
        this.kind = kind;
        this.retryAfterSec = retryAfterSec;
    }
}

/** The input as parts; a plain string is one text part. */
const toParts = (input) => {
    if (typeof input === 'string') return [{ text: input }];
    if (Array.isArray(input)) return input.flatMap((p) => (typeof p === 'string' ? [{ text: p }] : [p]));
    if (input && Array.isArray(input.contents)) return input.contents.flatMap((c) => c.parts || []);
    return [{ text: String(input ?? '') }];
};
const mediaKindOf = (part) => {
    const mime = String(part && part.inlineData && part.inlineData.mimeType || '');
    if (mime.startsWith('audio/')) return 'audio';
    if (mime.startsWith('image/')) return 'image';
    return mime ? 'other' : null;
};
/** What an input needs: { image, audio }. */
const needsOf = (input) => {
    const kinds = toParts(input).map(mediaKindOf);
    return { image: kinds.includes('image'), audio: kinds.includes('audio') };
};
const capsOf = (config) => (Array.isArray(config.capabilities) && config.capabilities.length ? config.capabilities : ['text']);

const unsupported = (config, what) => new AIProviderError(`${config.name || config.provider} cannot read ${what}`, { kind: 'unsupported' });

/** Throws `unsupported` when the key cannot read the media in the input. */
const assertCanRead = (config, input) => {
    const need = needsOf(input);
    const caps = capsOf(config);
    if (need.audio && !caps.includes('audio')) throw unsupported(config, 'audio');
    if (need.image && !caps.includes('image')) throw unsupported(config, 'images');
};

const estimateTokens = (input) => ({ totalTokens: Math.ceil(toParts(input).map((p) => p.text || '').join(' ').length / 4) });

// ── Google ──────────────────────────────────────────────────────────────────────────────────
const googleModel = (config, deps = {}) => {
    const Gen = deps.GoogleGenerativeAI || GoogleGenerativeAI;
    const model = new Gen(config.api_key).getGenerativeModel({ model: config.model || PROVIDERS.google.defaultModel });
    return {
        async generateContent(input) {
            assertCanRead(config, input);
            return model.generateContent(input);
        },
        async countTokens(input) {
            try { return await model.countTokens(input); } catch (e) { return estimateTokens(input); }
        },
    };
};

// ── OpenAI-compatible ───────────────────────────────────────────────────────────────────────
const isWhisper = (model) => /whisper/i.test(String(model || ''));

const httpError = async (res, where) => {
    let body = '';
    try { body = (await res.text()).slice(0, 500); } catch (e) { /* no body */ }
    const retryAfter = Number(res.headers && res.headers.get && res.headers.get('retry-after'));
    return new AIProviderError(`[${res.status}] ${where}: ${body || res.statusText || 'request failed'}`, {
        status: res.status, retryAfterSec: Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : null,
    });
};

const openAiModel = (config, deps = {}) => {
    const fetchFn = deps.fetch || globalThis.fetch;
    const base = String(config.base_url || (PROVIDERS[config.provider] || {}).baseUrl || '').replace(/\/+$/, '');
    if (!base) throw new AIProviderError(`${config.name || config.provider}: no API address (base URL)`, { kind: 'auth' });
    const auth = { Authorization: `Bearer ${config.api_key}` };

    const transcribe = async (audioPart) => {
        const mime = audioPart.inlineData.mimeType.split(';')[0];
        const ext = (mime.split('/')[1] || 'ogg').replace('mpeg', 'mp3');
        const form = new FormData();
        form.append('file', new Blob([Buffer.from(audioPart.inlineData.data, 'base64')], { type: mime }), `voice.${ext}`);
        form.append('model', config.model);
        form.append('response_format', 'json');
        const res = await fetchFn(`${base}/audio/transcriptions`, { method: 'POST', headers: auth, body: form, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
        if (!res.ok) throw await httpError(res, 'transcription');
        const json = await res.json();
        const text = String(json.text || '').trim();
        return { response: { text: () => text, usageMetadata: { promptTokenCount: 0, candidatesTokenCount: Math.ceil(text.length / 4) } } };
    };

    return {
        async generateContent(input) {
            assertCanRead(config, input);
            const parts = toParts(input);
            const audio = parts.find((p) => mediaKindOf(p) === 'audio');
            if (audio) {
                if (!isWhisper(config.model)) throw unsupported(config, 'audio (use a Whisper model)');
                return transcribe(audio);
            }
            if (isWhisper(config.model)) throw unsupported(config, 'text (a Whisper model only transcribes audio)');
            const hasImage = parts.some((p) => mediaKindOf(p) === 'image');
            const content = hasImage
                ? parts.map((p) => (p.inlineData
                    ? { type: 'image_url', image_url: { url: `data:${p.inlineData.mimeType.split(';')[0]};base64,${p.inlineData.data}` } }
                    : { type: 'text', text: String(p.text || '') }))
                : parts.map((p) => p.text || '').join('\n');
            const res = await fetchFn(`${base}/chat/completions`, {
                method: 'POST',
                headers: { ...auth, 'Content-Type': 'application/json' },
                body: JSON.stringify({ model: config.model, messages: [{ role: 'user', content }] }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!res.ok) throw await httpError(res, 'chat');
            const json = await res.json();
            const text = String((json.choices && json.choices[0] && json.choices[0].message && json.choices[0].message.content) || '').trim();
            const usage = json.usage || {};
            return { response: { text: () => text, usageMetadata: { promptTokenCount: usage.prompt_tokens || 0, candidatesTokenCount: usage.completion_tokens || 0 } } };
        },
        async countTokens(input) { return estimateTokens(input); },
    };
};

/** The model object for a pool entry. */
const createModel = (config, deps) => {
    const preset = PROVIDERS[config.provider] || PROVIDERS.custom;
    return preset.kind === 'google' ? googleModel(config, deps) : openAiModel(config, deps);
};

// ── Error rules ─────────────────────────────────────────────────────────────────────────────
const QUOTA = /\b429\b|quota|rate.?limit|resource.?exhausted|too many requests|tokens per (minute|day)/i;
// The model name is wrong or closed for this key (e.g. Google: "no longer available to new users"): change the model
const MODEL_UNAVAILABLE = /no longer available|is not found for api version|model[^.]{0,80}(not found|does not exist|not supported|unavailable)|unknown model|model_not_found/i;
const AUTH = /\b(401|403)\b|api[_ ]?key[_ ]?invalid|invalid api key|unauthori[sz]ed|permission denied|key not found|forbidden/i;
const TRANSIENT = /\b(500|502|503|504)\b|service unavailable|high demand|overloaded|fetch failed|econnreset|etimedout|enotfound|network|socket hang up|timeout|aborted/i;
const PER_DAY = /per.?day|perday|daily/i;

const classifyError = (err) => {
    if (err && err.kind && err.kind !== 'other') return err.kind;
    const msg = String((err && err.message) || err || '');
    const status = err && err.status;
    if (status === 429 || QUOTA.test(msg)) return 'quota';
    if (MODEL_UNAVAILABLE.test(msg) || (status === 404 && /model/i.test(msg))) return 'model';
    if (status === 401 || status === 403 || AUTH.test(msg)) return 'auth';
    if ((status && status >= 500) || TRANSIENT.test(msg)) return 'transient';
    return 'other';
};

/** Next 00:00 in America/Los_Angeles (when Google's daily free quota resets). */
const nextPacificMidnight = (now = new Date()) => {
    const fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    const [hh, m, s] = fmt.format(now).split(':').map((x) => parseInt(x, 10));
    const h = hh % 24; // some ICU versions print midnight as "24"
    const secondsToMidnight = 24 * 3600 - (h * 3600 + m * 60 + s);
    return new Date(now.getTime() + secondsToMidnight * 1000);
};

/** "retry in 6h22m12.6s" / "retryDelay":"22932s" / "try again in 1m30s" -> seconds, or null. */
const retrySecondsFromMessage = (msg) => {
    const delay = /"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i.exec(msg);
    if (delay) return Math.ceil(Number(delay[1]));
    const m = /(?:retry|try again)\s+in\s+((?:\d+(?:\.\d+)?\s*[hms]\s*)+)/i.exec(msg);
    if (!m) return null;
    let total = 0;
    for (const [, n, unit] of m[1].matchAll(/(\d+(?:\.\d+)?)\s*([hms])/gi)) total += Number(n) * ({ h: 3600, m: 60, s: 1 }[unit.toLowerCase()]);
    return total > 0 ? Math.ceil(total) : null;
};

/** When a key may be tried again after `kind`. */
const cooldownUntil = (err, kind, now = new Date()) => {
    const msg = String((err && err.message) || err || '');
    const fromServer = (err && err.retryAfterSec) || retrySecondsFromMessage(msg);
    if (kind === 'quota') {
        if (fromServer) return new Date(now.getTime() + (fromServer + 5) * 1000);
        if (PER_DAY.test(msg)) return nextPacificMidnight(now);
        return new Date(now.getTime() + 60 * 1000);
    }
    if (kind === 'transient') return new Date(now.getTime() + (fromServer ? fromServer * 1000 : 60 * 1000));
    if (kind === 'other') return new Date(now.getTime() + 10 * 60 * 1000);
    return null;
};

/** For the owner: never the whole key. */
const maskKey = (key) => {
    const k = String(key || '');
    if (k.length <= 8) return '••••';
    return `${k.slice(0, 4)}••••${k.slice(-4)}`;
};

module.exports = {
    PROVIDERS, CAPABILITIES, AIProviderError, createModel, classifyError, cooldownUntil, retrySecondsFromMessage,
    nextPacificMidnight, needsOf, toParts, maskKey,
};
