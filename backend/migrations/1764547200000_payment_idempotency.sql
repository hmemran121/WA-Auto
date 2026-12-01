-- Up Migration
-- Phase A-8: payment idempotency and attribution.
--  * idempotency_key: client-generated per "collect payment" submit. UNIQUE, so a double-click, a
--    retried request or a replayed request can never record the same payment twice.
--  * created_by: the user who recorded the row (NULL for historical rows and system transfers).
--  * kind: 'payment' (money received), 'adjustment' (correction, may be negative; needs
--    ledger.adjust + reason), 'linked' (mirror of a predecessor's payment on its debt-chain head),
--    'transfer' (balance carried over by an order merge).
--  * reason: required for adjustments.
--
-- Additive only: no existing rows are changed except the kind backfill for recognisable rows.

ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS idempotency_key VARCHAR(100);
ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS created_by UUID;
ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS kind VARCHAR(20) NOT NULL DEFAULT 'payment';
ALTER TABLE order_payments ADD COLUMN IF NOT EXISTS reason TEXT;

UPDATE order_payments SET kind = 'linked' WHERE kind = 'payment' AND notes LIKE '[LINKED] Payment from Predecessor%';
UPDATE order_payments SET kind = 'transfer' WHERE kind = 'payment' AND method = 'transfer';

CREATE UNIQUE INDEX IF NOT EXISTS order_payments_idempotency_key_uniq
    ON order_payments (idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_order_payments_order ON order_payments (order_id, payment_date);

ALTER TABLE order_payments DROP CONSTRAINT IF EXISTS order_payments_adjustment_reason_chk;
ALTER TABLE order_payments ADD CONSTRAINT order_payments_adjustment_reason_chk
    CHECK (kind <> 'adjustment' OR (reason IS NOT NULL AND length(btrim(reason)) > 0));

-- Down Migration
ALTER TABLE order_payments DROP CONSTRAINT IF EXISTS order_payments_adjustment_reason_chk;
DROP INDEX IF EXISTS idx_order_payments_order;
DROP INDEX IF EXISTS order_payments_idempotency_key_uniq;
ALTER TABLE order_payments DROP COLUMN IF EXISTS reason;
ALTER TABLE order_payments DROP COLUMN IF EXISTS kind;
ALTER TABLE order_payments DROP COLUMN IF EXISTS created_by;
ALTER TABLE order_payments DROP COLUMN IF EXISTS idempotency_key;
