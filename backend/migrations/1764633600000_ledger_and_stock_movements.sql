-- Up Migration
-- Phase B-1: append-only money and stock history.
--
-- customer_ledger_entries: what a customer owes = SUM(amount). Positive = customer owes us,
--   negative = money received / credit. Rows are never updated or deleted (trigger below);
--   corrections are new rows. source_key makes every posting idempotent ("payment:123").
-- stock_movements: signed quantity changes per product (and optional variant). Current stock =
--   SUM(quantity) once the opening snapshot is posted.
--
-- Nothing reads or writes these tables yet: the opening balances are posted at cutover, after the
-- reconcile report (scripts/reports/opening-balance-reconcile.js) is signed off.
-- TRUNCATE is not blocked (the test suite resets tables); production never truncates.

CREATE TABLE IF NOT EXISTS customer_ledger_entries (
    id              BIGSERIAL PRIMARY KEY,
    tenant_id       UUID,
    customer_number VARCHAR(50)   NOT NULL,
    entry_type      VARCHAR(30)   NOT NULL,
    amount          NUMERIC(15,2) NOT NULL,
    order_id        INTEGER REFERENCES orders(id) ON DELETE RESTRICT,
    payment_id      INTEGER REFERENCES order_payments(id) ON DELETE RESTRICT,
    source_key      VARCHAR(120),
    reason          TEXT,
    created_by      UUID,
    created_at      TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT customer_ledger_entry_type_chk CHECK (entry_type IN (
        'opening_balance',    -- cutover snapshot per customer
        'order_charge',       -- order confirmed: items + delivery - discount (never carried debt)
        'order_reversal',     -- order cancelled/returned: negative of its charge
        'weight_adjustment',  -- fish: actual vs estimated weight at /manifest
        'payment',            -- money received (negative)
        'payment_adjustment', -- correction of a recorded payment (ledger.adjust, reason required)
        'manual_adjustment'   -- write-off / goodwill / data fix (ledger.adjust, reason required)
    )),
    CONSTRAINT customer_ledger_amount_nonzero_chk CHECK (amount <> 0 OR entry_type = 'opening_balance'),
    CONSTRAINT customer_ledger_reason_chk CHECK (
        entry_type NOT IN ('payment_adjustment', 'manual_adjustment')
        OR (reason IS NOT NULL AND length(btrim(reason)) > 0)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS customer_ledger_source_key_uniq
    ON customer_ledger_entries (source_key) WHERE source_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_customer_ledger_customer ON customer_ledger_entries (customer_number, created_at, id);
CREATE INDEX IF NOT EXISTS idx_customer_ledger_order ON customer_ledger_entries (order_id) WHERE order_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS stock_movements (
    id            BIGSERIAL PRIMARY KEY,
    tenant_id     UUID,
    -- No FK: products can be deleted from the catalog, their stock history must stay.
    product_id    INTEGER       NOT NULL,
    product_name  VARCHAR(255),
    variant_name  VARCHAR(150),
    movement_type VARCHAR(30)   NOT NULL,
    quantity      NUMERIC(12,3) NOT NULL,
    order_id      INTEGER REFERENCES orders(id) ON DELETE RESTRICT,
    procurement_id INTEGER,
    source_key    VARCHAR(120),
    reason        TEXT,
    created_by    UUID,
    created_at    TIMESTAMPTZ   NOT NULL DEFAULT NOW(),
    CONSTRAINT stock_movement_type_chk CHECK (movement_type IN (
        'opening',           -- cutover snapshot
        'order_deduct',      -- order confirmed (fish: estimated gross weight)
        'order_return',      -- order cancelled/returned/edited
        'weight_adjustment', -- fish: actual vs estimated at /manifest
        'purchase',          -- procurement received
        'manual_adjustment'  -- stock count / spoilage (reason required)
    )),
    CONSTRAINT stock_movement_nonzero_chk CHECK (quantity <> 0 OR movement_type = 'opening'),
    CONSTRAINT stock_movement_reason_chk CHECK (
        movement_type <> 'manual_adjustment' OR (reason IS NOT NULL AND length(btrim(reason)) > 0)
    )
);
CREATE UNIQUE INDEX IF NOT EXISTS stock_movements_source_key_uniq
    ON stock_movements (source_key) WHERE source_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_stock_movements_product ON stock_movements (product_id, variant_name, created_at, id);
CREATE INDEX IF NOT EXISTS idx_stock_movements_order ON stock_movements (order_id) WHERE order_id IS NOT NULL;

-- Append-only: history rows can never be changed or removed (corrections are new rows).
CREATE OR REPLACE FUNCTION forbid_history_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: % is not allowed (post a correcting entry instead)', TG_TABLE_NAME, TG_OP
        USING ERRCODE = 'restrict_violation';
END
$$;

DROP TRIGGER IF EXISTS customer_ledger_append_only ON customer_ledger_entries;
CREATE TRIGGER customer_ledger_append_only BEFORE UPDATE OR DELETE ON customer_ledger_entries
    FOR EACH ROW EXECUTE FUNCTION forbid_history_mutation();
DROP TRIGGER IF EXISTS stock_movements_append_only ON stock_movements;
CREATE TRIGGER stock_movements_append_only BEFORE UPDATE OR DELETE ON stock_movements
    FOR EACH ROW EXECUTE FUNCTION forbid_history_mutation();

CREATE OR REPLACE VIEW customer_ledger_balances AS
    SELECT customer_number,
           SUM(amount)      AS balance,
           COUNT(*)         AS entries,
           MAX(created_at)  AS last_entry_at
    FROM customer_ledger_entries
    GROUP BY customer_number;

CREATE OR REPLACE VIEW stock_levels AS
    SELECT product_id, variant_name,
           SUM(quantity)   AS quantity,
           MAX(created_at) AS last_movement_at
    FROM stock_movements
    GROUP BY product_id, variant_name;

-- Down Migration
DROP VIEW IF EXISTS stock_levels;
DROP VIEW IF EXISTS customer_ledger_balances;
DROP TRIGGER IF EXISTS stock_movements_append_only ON stock_movements;
DROP TRIGGER IF EXISTS customer_ledger_append_only ON customer_ledger_entries;
DROP FUNCTION IF EXISTS forbid_history_mutation();
DROP TABLE IF EXISTS stock_movements;
DROP TABLE IF EXISTS customer_ledger_entries;
