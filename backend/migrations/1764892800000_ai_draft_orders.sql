-- Up Migration
-- Phase B-3: AI draft orders.
--  * orders.source_message_id: the WhatsApp message that produced an AI draft. UNIQUE, so a
--    re-processed message (retry queue, duplicate event, restart) can never create a second draft.
--  * orders.needs_review: the draft has items the catalog could not match/price; staff must fix
--    them before confirming.
-- Drafts use status 'ai_draft': they take no stock and post nothing to the ledger
-- (order_ledger_target() already returns 0 for ai_draft) until staff confirm them.

ALTER TABLE orders ADD COLUMN IF NOT EXISTS source_message_id VARCHAR(150);
ALTER TABLE orders ADD COLUMN IF NOT EXISTS needs_review BOOLEAN NOT NULL DEFAULT FALSE;
CREATE UNIQUE INDEX IF NOT EXISTS orders_source_message_id_uniq
    ON orders (source_message_id) WHERE source_message_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_orders_ai_draft ON orders (created_at DESC) WHERE status = 'ai_draft';

-- Down Migration
DROP INDEX IF EXISTS idx_orders_ai_draft;
DROP INDEX IF EXISTS orders_source_message_id_uniq;
ALTER TABLE orders DROP COLUMN IF EXISTS needs_review;
ALTER TABLE orders DROP COLUMN IF EXISTS source_message_id;
