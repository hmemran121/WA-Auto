-- Up Migration
-- AI key pool (2026-12-03): many AI API keys from several providers; the hub uses one until its quota ends,
-- rests it until the quota resets (cooldown_until) and moves on to the next, in a cycle.
--   base_url      OpenAI-compatible endpoint (Groq, GitHub Models, OpenRouter, ...); NULL for Google
--   capabilities  what the key / model can read: text, image, audio
--   priority      lower is tried first (after the primary key)
--   cooldown_until / last_used_at / last_ok_at / success_count / failure_count: rotation state shown to the owner

ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS base_url TEXT;
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS capabilities TEXT[] NOT NULL DEFAULT '{text}';
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS priority INTEGER NOT NULL DEFAULT 100;
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS cooldown_until TIMESTAMPTZ;
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ;
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS last_ok_at TIMESTAMPTZ;
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS success_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE ai_api_configs ADD COLUMN IF NOT EXISTS failure_count INTEGER NOT NULL DEFAULT 0;

-- Existing keys are Google Gemini keys: Gemini models read text, images and audio
UPDATE ai_api_configs SET capabilities = '{text,image,audio}' WHERE provider = 'google' AND capabilities = '{text}';

-- Down Migration
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS failure_count;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS success_count;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS last_ok_at;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS last_used_at;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS cooldown_until;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS priority;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS capabilities;
ALTER TABLE ai_api_configs DROP COLUMN IF EXISTS base_url;
