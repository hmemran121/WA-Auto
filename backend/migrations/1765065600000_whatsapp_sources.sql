-- Up Migration
-- WhatsApp sources (groups, status, channels, broadcast): hybrid on/off instead of "everything is a customer".
--
--  * app_settings (defaults, chosen 2026-12-01): groups 'selected' (only groups switched on below),
--    status / channels / broadcast off.
--  * wa_sources: one row per group or channel the account is in. enabled = messages are kept and
--    shown in the inbox (staff can reply; the AI never replies in groups); download_media = media of
--    that group is downloaded (default off: "📷 Photo" placeholder only). New groups start OFF.
--  * messages.chat_kind: 'direct' | 'group' | 'status' | 'channel' | 'broadcast'. Non-direct chats
--    use messages.number as the chat key (the group id digits); they never create a customer.
--    sender_number / sender_name: who wrote it inside a group (linked to a customer by number).
--  * Data fix: before this, group messages were saved as if the group id were a customer's phone
--    number. Rows whose number is a WhatsApp group id (120363…, 18+ digits) become group messages,
--    the groups are registered (OFF), and the fake "customers" are removed (no orders reference them).

INSERT INTO app_settings (key, value)
SELECT k, v FROM (VALUES
    ('wa_source_groups', 'selected'),
    ('wa_source_status', 'false'),
    ('wa_source_channels', 'false'),
    ('wa_source_broadcast', 'false')
) AS d(k, v)
WHERE NOT EXISTS (SELECT 1 FROM app_settings a WHERE a.key = d.k);

CREATE TABLE IF NOT EXISTS wa_sources (
    jid            VARCHAR(120) PRIMARY KEY,
    chat_key       VARCHAR(60)  NOT NULL UNIQUE,
    kind           VARCHAR(12)  NOT NULL,
    name           VARCHAR(255),
    enabled        BOOLEAN      NOT NULL DEFAULT FALSE,
    download_media BOOLEAN      NOT NULL DEFAULT FALSE,
    last_seen_at   TIMESTAMPTZ,
    updated_by     UUID,
    updated_at     TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT wa_sources_kind_chk CHECK (kind IN ('group', 'channel', 'broadcast', 'status'))
);

ALTER TABLE messages ADD COLUMN IF NOT EXISTS chat_kind VARCHAR(12) NOT NULL DEFAULT 'direct';
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_number VARCHAR(50);
ALTER TABLE messages ADD COLUMN IF NOT EXISTS sender_name VARCHAR(150);
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_chat_kind_chk;
ALTER TABLE messages ADD CONSTRAINT messages_chat_kind_chk
    CHECK (chat_kind IN ('direct', 'group', 'status', 'channel', 'broadcast'));
CREATE INDEX IF NOT EXISTS idx_messages_chat_kind ON messages (chat_kind, number) WHERE chat_kind <> 'direct';

-- Is a non-direct chat visible right now? (direct chats always are)
CREATE OR REPLACE FUNCTION wa_source_visible(p_kind TEXT, p_key TEXT) RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$
    SELECT CASE
        WHEN p_kind = 'direct' THEN TRUE
        WHEN p_kind = 'group' THEN
            coalesce((SELECT value FROM app_settings WHERE key = 'wa_source_groups'), 'selected') = 'all'
            OR (coalesce((SELECT value FROM app_settings WHERE key = 'wa_source_groups'), 'selected') = 'selected'
                AND EXISTS (SELECT 1 FROM wa_sources s WHERE s.chat_key = p_key AND s.kind = 'group' AND s.enabled))
        WHEN p_kind = 'status' THEN coalesce((SELECT value FROM app_settings WHERE key = 'wa_source_status'), 'false') = 'true'
        WHEN p_kind = 'channel' THEN coalesce((SELECT value FROM app_settings WHERE key = 'wa_source_channels'), 'false') = 'true'
        WHEN p_kind = 'broadcast' THEN coalesce((SELECT value FROM app_settings WHERE key = 'wa_source_broadcast'), 'false') = 'true'
        ELSE FALSE END
$$;

-- Data fix for group messages stored as customers before this migration
INSERT INTO wa_sources (jid, chat_key, kind, name, enabled)
SELECT DISTINCT ON (m.number) m.number || '@g.us', m.number, 'group',
       (SELECT c.name FROM customers c WHERE c.number = m.number), FALSE
  FROM messages m
 WHERE m.number ~ '^120363[0-9]{12,}$'
ON CONFLICT (jid) DO NOTHING;

INSERT INTO wa_sources (jid, chat_key, kind, name, enabled)
SELECT c.number || '@g.us', c.number, 'group', c.name, FALSE
  FROM customers c
 WHERE c.number ~ '^120363[0-9]{12,}$'
ON CONFLICT (jid) DO NOTHING;

UPDATE messages SET chat_kind = 'group' WHERE number ~ '^120363[0-9]{12,}$' AND chat_kind = 'direct';

DELETE FROM customers c
 WHERE c.number ~ '^120363[0-9]{12,}$'
   AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_number = c.number);

-- Down Migration
DROP FUNCTION IF EXISTS wa_source_visible(TEXT, TEXT);
DROP INDEX IF EXISTS idx_messages_chat_kind;
ALTER TABLE messages DROP CONSTRAINT IF EXISTS messages_chat_kind_chk;
ALTER TABLE messages DROP COLUMN IF EXISTS sender_name;
ALTER TABLE messages DROP COLUMN IF EXISTS sender_number;
ALTER TABLE messages DROP COLUMN IF EXISTS chat_kind;
DROP TABLE IF EXISTS wa_sources;
DELETE FROM app_settings WHERE key IN ('wa_source_groups', 'wa_source_status', 'wa_source_channels', 'wa_source_broadcast');
