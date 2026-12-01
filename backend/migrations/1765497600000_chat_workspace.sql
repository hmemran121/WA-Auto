-- Up Migration
-- Team inbox (message-section Phase 2) + chat AI (Phase 3).
--
--  * conversations.assigned_to: the staff member handling the chat (NULL = unassigned).
--  * conversations.snoozed_until: follow-up reminder; the chat is hidden from the inbox until then
--    (or until the customer writes again), then it comes back with a reminder.
--  * conversations.ai_summary: last AI summary of the chat (on demand, so it is not recomputed on
--    every open).
--  * chat_notes: internal notes inside a chat; never sent to WhatsApp.
--  * pg_trgm index on messages.text for message search (skipped when the extension cannot be
--    created, e.g. without the privilege; search then still works, only slower).

ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_to   UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS assigned_at   TIMESTAMPTZ;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS snoozed_until TIMESTAMPTZ;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS snooze_note   VARCHAR(300);
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS snoozed_by    UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ai_summary    TEXT;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS ai_summary_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_conversations_assigned ON conversations (assigned_to) WHERE assigned_to IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_snoozed  ON conversations (snoozed_until) WHERE snoozed_until IS NOT NULL;

CREATE TABLE IF NOT EXISTS chat_notes (
    id         BIGSERIAL PRIMARY KEY,
    chat_key   VARCHAR(60)  NOT NULL,
    user_id    UUID REFERENCES users(id) ON DELETE SET NULL,
    user_name  VARCHAR(100),
    body       TEXT         NOT NULL,
    created_at TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT chat_notes_body_chk CHECK (length(btrim(body)) BETWEEN 1 AND 4000)
);
CREATE INDEX IF NOT EXISTS idx_chat_notes_chat ON chat_notes (chat_key, created_at);

DO $$
BEGIN
    BEGIN
        CREATE EXTENSION IF NOT EXISTS pg_trgm;
    EXCEPTION WHEN insufficient_privilege OR undefined_file THEN
        RAISE NOTICE 'pg_trgm not available: message search runs without a trigram index';
    END;
    IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
        EXECUTE 'CREATE INDEX IF NOT EXISTS idx_messages_text_trgm ON messages USING gin (text gin_trgm_ops)';
    END IF;
END $$;

-- Down Migration
DROP INDEX IF EXISTS idx_messages_text_trgm;
DROP TABLE IF EXISTS chat_notes;
DROP INDEX IF EXISTS idx_conversations_snoozed;
DROP INDEX IF EXISTS idx_conversations_assigned;
ALTER TABLE conversations DROP COLUMN IF EXISTS ai_summary_at;
ALTER TABLE conversations DROP COLUMN IF EXISTS ai_summary;
ALTER TABLE conversations DROP COLUMN IF EXISTS snoozed_by;
ALTER TABLE conversations DROP COLUMN IF EXISTS snooze_note;
ALTER TABLE conversations DROP COLUMN IF EXISTS snoozed_until;
ALTER TABLE conversations DROP COLUMN IF EXISTS assigned_at;
ALTER TABLE conversations DROP COLUMN IF EXISTS assigned_to;
