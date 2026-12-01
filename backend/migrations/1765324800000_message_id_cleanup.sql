-- Up Migration
-- Messages stored with incomplete ids / in the wrong chat (data fix after the WhatsApp Web id change).
--
-- whatsapp-web.js 1.34.6 no longer gets msg.id._serialized from current WhatsApp Web, so the worker
-- sent bare stanza ids ("3EB0602…") for messages we sent, and resolved the recipient of our own
-- messages to OUR number. The same message then also arrived via history with its full id
-- ("true_239…@lid_3EB0602…") in the right chat. The worker now builds full ids (serializeMsgId).
--
--  1. A bare-id row whose full-id twin exists is a duplicate: copy anything only it has (media),
--     then delete it.
--  2. A direct message whose full id names a different chat than the one it is filed under
--     (remote jid -> conversations.jid) is moved to that chat.
--  3. Conversations touched by 1/2 get their last message recomputed.

CREATE TEMP TABLE _touched_chats (chat_key VARCHAR(60)) ON COMMIT DROP;

-- 1. duplicates with a bare stanza id
UPDATE messages f
   SET media_path = coalesce(f.media_path, b.media_path),
       media_type = coalesce(f.media_type, b.media_type)
  FROM messages b
 WHERE b.whatsapp_id IS NOT NULL
   AND b.whatsapp_id !~ '^(true|false)_'
   AND f.id <> b.id
   AND f.whatsapp_id ~ '^(true|false)_'
   AND split_part(f.whatsapp_id, '_', 3) = b.whatsapp_id
   AND f.media_path IS NULL AND b.media_path IS NOT NULL;

INSERT INTO _touched_chats
SELECT DISTINCT b.number FROM messages b
 WHERE b.whatsapp_id IS NOT NULL AND b.whatsapp_id !~ '^(true|false)_'
   AND EXISTS (SELECT 1 FROM messages f WHERE f.id <> b.id AND f.whatsapp_id ~ '^(true|false)_'
                                         AND split_part(f.whatsapp_id, '_', 3) = b.whatsapp_id);

DELETE FROM messages b
 WHERE b.whatsapp_id IS NOT NULL
   AND b.whatsapp_id !~ '^(true|false)_'
   AND EXISTS (SELECT 1 FROM messages f WHERE f.id <> b.id AND f.whatsapp_id ~ '^(true|false)_'
                                         AND split_part(f.whatsapp_id, '_', 3) = b.whatsapp_id);

-- 2. direct messages filed under the wrong chat (remember the chats they leave, too)
INSERT INTO _touched_chats
SELECT DISTINCT m.number
  FROM messages m JOIN conversations cv ON cv.kind = 'direct' AND cv.jid = split_part(m.whatsapp_id, '_', 2)
 WHERE m.chat_kind = 'direct'
   AND m.whatsapp_id ~ '^(true|false)_[^_]+@(lid|c\.us)_'
   AND cv.chat_key <> m.number;

WITH moved AS (
    UPDATE messages m
       SET number = cv.chat_key
      FROM conversations cv
     WHERE m.chat_kind = 'direct'
       AND m.whatsapp_id ~ '^(true|false)_[^_]+@(lid|c\.us)_'
       AND cv.kind = 'direct'
       AND cv.jid = split_part(m.whatsapp_id, '_', 2)
       AND cv.chat_key <> m.number
       AND NOT EXISTS (SELECT 1 FROM messages d WHERE d.whatsapp_id = m.whatsapp_id AND d.id <> m.id)
    RETURNING cv.chat_key AS new_key
)
INSERT INTO _touched_chats SELECT new_key FROM moved;

-- 3. recompute the last message of touched conversations (both the old and the new chat)
UPDATE conversations cv
   SET last_message_at = x.ts,
       last_message_preview = x.preview,
       last_direction = x.dir,
       updated_at = NOW()
  FROM (
        SELECT DISTINCT ON (number) number, timestamp AS ts,
               left(coalesce(nullif(btrim(text), ''), CASE WHEN media_path IS NOT NULL THEN '📎 Media' END), 200) AS preview,
               CASE WHEN type = 'received' THEN 'in' ELSE 'out' END AS dir
          FROM messages
         WHERE number IN (SELECT chat_key FROM _touched_chats)
         ORDER BY number, timestamp DESC NULLS LAST, id DESC
       ) x
 WHERE cv.chat_key = x.number;

-- Down Migration
-- Data clean-up only; restore from backup if ever needed.
SELECT 1;
