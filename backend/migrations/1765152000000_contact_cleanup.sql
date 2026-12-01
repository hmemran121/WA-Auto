-- Up Migration
-- Contact/message clean-up after the WhatsApp sources change.
--  * The inbox sync re-created group "customers" (it recognised groups by chat.isGroup, which is
--    not reliable in current WhatsApp Web). The code now recognises groups by their jid; remove the
--    rows again (they have no orders) and make sure the groups exist in wa_sources (switched OFF).
--  * Junk from an old contact sync / a status image: customers whose number is empty or not a
--    phone number, and direct "messages" stored under such a number (one was a base64 JPEG
--    thumbnail saved as text).

INSERT INTO wa_sources (jid, chat_key, kind, name, enabled)
SELECT c.number || '@g.us', c.number, 'group', c.name, FALSE
  FROM customers c
 WHERE c.number ~ '^120363[0-9]{12,}$'
ON CONFLICT (jid) DO NOTHING;

DELETE FROM customers c
 WHERE c.number ~ '^120363[0-9]{12,}$'
   AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_number = c.number);

DELETE FROM messages
 WHERE chat_kind = 'direct'
   AND number !~ '^[0-9]{6,}$';

DELETE FROM customers c
 WHERE coalesce(c.number, '') !~ '^[0-9]{6,}$'
   AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.customer_number = c.number);

-- Down Migration
-- Data clean-up only; nothing to undo (restore from backup if ever needed).
SELECT 1;
