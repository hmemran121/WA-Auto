-- Up Migration
-- Conversations: one row per chat, separate from messages (the inbox list comes from here).
--
-- Before: the Messages list was built from the latest 500 stored messages, so a chat without a
-- stored message (most WhatsApp threads: WhatsApp Web loads messages only when a chat is opened)
-- never appeared, and older chats silently fell out of the list as new messages arrived.
--
-- chat_key is the same key as messages.number (phone digits, group id digits, 'status-updates').
-- Rows come from (a) the WhatsApp thread index sync (all chats, sorted by activity) and (b) a
-- trigger on messages, so every writer keeps the list current without app changes.
-- A conversation is NOT a customer: the thread sync never creates customers.

CREATE TABLE IF NOT EXISTS conversations (
    chat_key             VARCHAR(60) PRIMARY KEY,
    jid                  VARCHAR(120),
    kind                 VARCHAR(12)  NOT NULL DEFAULT 'direct',
    name                 VARCHAR(255),
    last_message_at      TIMESTAMPTZ,
    last_message_preview TEXT,
    last_direction       VARCHAR(4),
    unread_count         INTEGER      NOT NULL DEFAULT 0,
    archived             BOOLEAN      NOT NULL DEFAULT FALSE,
    pinned               BOOLEAN      NOT NULL DEFAULT FALSE,
    wa_synced_at         TIMESTAMPTZ,
    created_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT conversations_kind_chk CHECK (kind IN ('direct', 'group', 'status', 'channel', 'broadcast')),
    CONSTRAINT conversations_direction_chk CHECK (last_direction IS NULL OR last_direction IN ('in', 'out'))
);
CREATE INDEX IF NOT EXISTS idx_conversations_activity ON conversations (last_message_at DESC NULLS LAST, chat_key);
CREATE INDEX IF NOT EXISTS idx_conversations_name ON conversations (lower(name));

-- Keep conversations current from every message insert. Unread only counts live incoming
-- messages (an imported history batch must not create hundreds of "unread").
CREATE OR REPLACE FUNCTION touch_conversation_from_message() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_dir TEXT := CASE WHEN NEW.type = 'received' THEN 'in' ELSE 'out' END;
    v_ts  TIMESTAMPTZ := coalesce(NEW.timestamp, NOW());
    v_preview TEXT := left(coalesce(nullif(btrim(NEW.text), ''), CASE WHEN NEW.media_path IS NOT NULL THEN '📎 Media' END), 200);
    v_live BOOLEAN := NEW.type = 'received' AND coalesce(NEW.timestamp, NOW()) > NOW() - INTERVAL '5 minutes';
BEGIN
    IF NEW.number IS NULL OR NEW.number !~ '^[0-9-]{6,}$|^status-updates$' THEN
        RETURN NEW;
    END IF;
    INSERT INTO conversations (chat_key, kind, last_message_at, last_message_preview, last_direction, unread_count)
    VALUES (NEW.number, coalesce(NEW.chat_kind, 'direct'), v_ts, v_preview, v_dir, CASE WHEN v_live THEN 1 ELSE 0 END)
    ON CONFLICT (chat_key) DO UPDATE SET
        kind = EXCLUDED.kind,
        last_message_at      = CASE WHEN conversations.last_message_at IS NULL OR EXCLUDED.last_message_at >= conversations.last_message_at
                                    THEN EXCLUDED.last_message_at ELSE conversations.last_message_at END,
        last_message_preview = CASE WHEN conversations.last_message_at IS NULL OR EXCLUDED.last_message_at >= conversations.last_message_at
                                    THEN coalesce(EXCLUDED.last_message_preview, conversations.last_message_preview) ELSE conversations.last_message_preview END,
        last_direction       = CASE WHEN conversations.last_message_at IS NULL OR EXCLUDED.last_message_at >= conversations.last_message_at
                                    THEN EXCLUDED.last_direction ELSE conversations.last_direction END,
        unread_count = CASE WHEN v_dir = 'out' AND EXCLUDED.last_message_at >= coalesce(conversations.last_message_at, EXCLUDED.last_message_at)
                            THEN 0 ELSE conversations.unread_count + EXCLUDED.unread_count END,
        archived = CASE WHEN v_live THEN FALSE ELSE conversations.archived END,
        updated_at = NOW();
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS messages_touch_conversation ON messages;
CREATE TRIGGER messages_touch_conversation AFTER INSERT ON messages
    FOR EACH ROW EXECUTE FUNCTION touch_conversation_from_message();

-- Backfill from the messages already stored
INSERT INTO conversations (chat_key, kind, last_message_at, last_message_preview, last_direction)
SELECT DISTINCT ON (m.number)
       m.number, coalesce(m.chat_kind, 'direct'), m.timestamp,
       left(coalesce(nullif(btrim(m.text), ''), CASE WHEN m.media_path IS NOT NULL THEN '📎 Media' END), 200),
       CASE WHEN m.type = 'received' THEN 'in' ELSE 'out' END
  FROM messages m
 WHERE m.number ~ '^[0-9-]{6,}$|^status-updates$'
 ORDER BY m.number, m.timestamp DESC NULLS LAST, m.id DESC
ON CONFLICT (chat_key) DO NOTHING;

-- Down Migration
DROP TRIGGER IF EXISTS messages_touch_conversation ON messages;
DROP FUNCTION IF EXISTS touch_conversation_from_message();
DROP TABLE IF EXISTS conversations;
