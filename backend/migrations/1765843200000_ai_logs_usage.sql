-- Up Migration
-- AI usage tracking (2026-12-03): every AI call is logged with the key, provider and model that ran it, and
-- failed calls are logged too (quota, auth, ...), so the owner can see where tokens and quota go.

ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS provider VARCHAR(30);
ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS model VARCHAR(100);
ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS key_label VARCHAR(120);
ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS status VARCHAR(10) NOT NULL DEFAULT 'ok';
ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS error_kind VARCHAR(20);
ALTER TABLE ai_logs ADD COLUMN IF NOT EXISTS error_message TEXT;

CREATE INDEX IF NOT EXISTS ai_logs_timestamp_idx ON ai_logs ("timestamp" DESC);

-- Rows written before this: the key from api_config_id, or the .env Gemini key (the only key until today)
UPDATE ai_logs l SET key_label = c.name, provider = c.provider, model = c.model
  FROM ai_api_configs c
 WHERE l.key_label IS NULL AND l.api_config_id = c.id;
UPDATE ai_logs SET key_label = 'Environment Key (.env)', provider = 'google', model = 'gemini-2.5-flash-lite'
 WHERE key_label IS NULL AND api_config_id IS NULL;
UPDATE ai_logs SET key_label = '(deleted key)' WHERE key_label IS NULL;

-- Down Migration
DROP INDEX IF EXISTS ai_logs_timestamp_idx;
ALTER TABLE ai_logs DROP COLUMN IF EXISTS error_message;
ALTER TABLE ai_logs DROP COLUMN IF EXISTS error_kind;
ALTER TABLE ai_logs DROP COLUMN IF EXISTS status;
ALTER TABLE ai_logs DROP COLUMN IF EXISTS key_label;
ALTER TABLE ai_logs DROP COLUMN IF EXISTS model;
ALTER TABLE ai_logs DROP COLUMN IF EXISTS provider;
