-- Up Migration
-- Phase A-7: messaging integrity.
--  * message_status_rank(): order of delivery states, so status updates can only move forward
--    (an out-of-order "delivered" ACK can no longer overwrite "read").
--  * messages.correlation_id: hub-assigned id of the dispatch that produced the message.
--  * UNIQUE(whatsapp_id): one row per WhatsApp message. Rows are upserted by whatsapp_id, so the
--    order in which message_create / send result / ACK arrive no longer matters.
--  * active_executions.in_flight_index: recipient being sent right now. After a crash that recipient
--    is skipped (counted as unconfirmed) instead of being messaged twice.
--
-- Pre-check on the live DB (2026-11-28, read-only): 21 messages, 0 duplicate whatsapp_id groups.
-- The dedupe below is defensive: it keeps the most advanced row per whatsapp_id.

CREATE OR REPLACE FUNCTION message_status_rank(status TEXT) RETURNS INTEGER
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN status IS NULL THEN 0
        WHEN status IN ('pending', 'in_flight', 'queued', 'unknown') THEN 5
        WHEN status = 'sent' THEN 10
        WHEN status = 'failed' OR status LIKE 'error%' THEN 15
        WHEN status = 'delivered' THEN 20
        WHEN status = 'read' THEN 30
        WHEN status = 'played' THEN 40
        ELSE 1  -- 'received' and other non-delivery states: any delivery state may replace them
    END
$$;

DELETE FROM messages m
USING messages keep
WHERE m.whatsapp_id IS NOT NULL
  AND m.whatsapp_id = keep.whatsapp_id
  AND m.id <> keep.id
  AND (message_status_rank(keep.status), keep.id) > (message_status_rank(m.status), m.id);

CREATE UNIQUE INDEX IF NOT EXISTS messages_whatsapp_id_uniq ON messages (whatsapp_id) WHERE whatsapp_id IS NOT NULL;

ALTER TABLE messages ADD COLUMN IF NOT EXISTS correlation_id VARCHAR(64);
CREATE INDEX IF NOT EXISTS idx_messages_correlation ON messages (correlation_id) WHERE correlation_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_messages_number_ts ON messages (number, timestamp DESC, id DESC);

ALTER TABLE active_executions ADD COLUMN IF NOT EXISTS in_flight_index INTEGER;

-- Down Migration
ALTER TABLE active_executions DROP COLUMN IF EXISTS in_flight_index;
DROP INDEX IF EXISTS idx_messages_number_ts;
DROP INDEX IF EXISTS idx_messages_correlation;
ALTER TABLE messages DROP COLUMN IF EXISTS correlation_id;
DROP INDEX IF EXISTS messages_whatsapp_id_uniq;
DROP FUNCTION IF EXISTS message_status_rank(TEXT);
