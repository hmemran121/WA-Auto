-- Up Migration
-- Message section Phase 4 + follow-ups.
--
--  * chat_views: saved inbox filters. owner_id = the user (personal) or NULL (team view, made by a
--    manager). `rules` is a whitelisted JSON object turned into SQL by core/messaging/chat-views.js.
--  * user_settings: small per-user preferences (e.g. which built-in inbox filters are hidden).
--  * messages.sent_by / sent_via: who sent an outgoing message ('staff' with the user id, 'ai',
--    'campaign', 'phone' = typed on the phone, 'system'), for the response-time (SLA) report.
--  * intelligent_product_catalog.aliases: other names customers use for a product (AI order drafts).
--  * push_subscriptions: browser Web Push endpoints per user (PWA notifications).

CREATE TABLE IF NOT EXISTS chat_views (
    id          BIGSERIAL PRIMARY KEY,
    owner_id    UUID REFERENCES users(id) ON DELETE CASCADE,
    name        VARCHAR(60)  NOT NULL,
    icon        VARCHAR(16),
    rules       JSONB        NOT NULL DEFAULT '{}'::jsonb,
    position    INTEGER      NOT NULL DEFAULT 0,
    created_by  UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at  TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chat_views_name_chk CHECK (length(btrim(name)) BETWEEN 1 AND 60)
);
CREATE INDEX IF NOT EXISTS idx_chat_views_owner ON chat_views (owner_id, position);

CREATE TABLE IF NOT EXISTS user_settings (
    user_id    UUID        NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    key        VARCHAR(60) NOT NULL,
    value      JSONB       NOT NULL DEFAULT '{}'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, key)
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_by  UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sent_via VARCHAR(10);
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sent_via_chk;
ALTER TABLE messages ADD CONSTRAINT messages_sent_via_chk
    CHECK (sent_via IS NULL OR sent_via IN ('staff', 'ai', 'campaign', 'phone', 'system'));
CREATE INDEX IF NOT EXISTS idx_messages_number_ts ON messages (number, timestamp);

ALTER TABLE intelligent_product_catalog ADD COLUMN IF NOT EXISTS aliases TEXT[] NOT NULL DEFAULT '{}';

CREATE TABLE IF NOT EXISTS push_subscriptions (
    id           BIGSERIAL PRIMARY KEY,
    user_id      UUID         NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    endpoint     TEXT         NOT NULL UNIQUE,
    keys         JSONB        NOT NULL,
    user_agent   VARCHAR(300),
    created_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    last_used_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user ON push_subscriptions (user_id);

-- Down Migration
DROP TABLE IF EXISTS push_subscriptions;
ALTER TABLE intelligent_product_catalog DROP COLUMN IF EXISTS aliases;
DROP INDEX IF EXISTS idx_messages_number_ts;
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_sent_via_chk;
ALTER TABLE messages DROP COLUMN IF EXISTS sent_via;
ALTER TABLE messages DROP COLUMN IF EXISTS sent_by;
DROP TABLE IF EXISTS user_settings;
DROP TABLE IF EXISTS chat_views;
