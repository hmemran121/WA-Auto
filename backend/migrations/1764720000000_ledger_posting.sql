-- Up Migration
-- Phase B-1b: automatic, atomic posting into customer_ledger_entries / stock_movements.
--
-- Posting is done by triggers so that EVERY writer (OMS routes, fish module, merges, payment
-- service, catalog edits, procurement, legacy db.js helpers) is covered, in the same statement /
-- transaction as the change itself. Nothing is posted until the one-time cutover
-- (scripts/ledger/cutover.js) has posted the opening balances and inserted the ledger_state row.
--
-- Customer ledger rules (signed off 2026-12-01):
--   an order's ledger charge follows its OWN part = total_amount - due_added (carried old debt is
--   never charged twice); target is 0 when the order is cancelled / returned / merged / ai_draft.
--   Any change posts the difference (order_charge / order_reversal). Delivery moves no money.
--   order_payments rows of kind 'payment' / 'adjustment' post a credit (linked / transfer rows are
--   the same money seen on another order and post nothing).
-- Stock: any change of stock_quantity / variant stock posts the per-variant (or product-level)
--   difference. The app may label it via set_config('app.stock_movement' / 'app.stock_reason', ..., true).

CREATE TABLE IF NOT EXISTS ledger_state (
    id         BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (id),
    cutover_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    summary    JSONB
);

-- Own charge of the order already contained in the opening balance (set once by the cutover)
ALTER TABLE orders ADD COLUMN IF NOT EXISTS ledger_baseline NUMERIC(15,2);

ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movement_type_chk;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movement_type_chk CHECK (movement_type IN (
    'opening', 'order_deduct', 'order_return', 'weight_adjustment', 'purchase', 'manual_adjustment',
    'catalog_sync'  -- recorded by the catalog trigger without an app-provided label
));

CREATE OR REPLACE FUNCTION ledger_is_live() RETURNS BOOLEAN
LANGUAGE sql STABLE AS $$ SELECT EXISTS (SELECT 1 FROM ledger_state) $$;

CREATE OR REPLACE FUNCTION safe_numeric(v TEXT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN btrim(coalesce(v, '')) ~ '^-?[0-9]+(\.[0-9]+)?$' THEN btrim(v)::numeric ELSE 0 END
$$;

CREATE OR REPLACE FUNCTION order_ledger_target(p_status TEXT, p_total NUMERIC, p_due_added NUMERIC) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE WHEN p_status IN ('cancelled', 'returned', 'merged', 'ai_draft') THEN 0
                ELSE round(coalesce(p_total, 0) - coalesce(p_due_added, 0), 2) END
$$;

CREATE OR REPLACE FUNCTION app_user_id() RETURNS UUID
LANGUAGE plpgsql STABLE AS $$
DECLARE v TEXT := current_setting('app.user_id', true);
BEGIN
    IF v IS NULL OR v = '' THEN RETURN NULL; END IF;
    RETURN v::uuid;
EXCEPTION WHEN others THEN RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION sync_order_ledger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_target NUMERIC;
    v_posted NUMERIC;
    v_delta  NUMERIC;
    v_seq    INTEGER;
    v_type   TEXT;
    v_reason TEXT;
BEGIN
    IF NOT ledger_is_live() THEN RETURN NEW; END IF;

    v_target := order_ledger_target(NEW.status, NEW.total_amount, NEW.due_added);
    SELECT coalesce(sum(amount), 0), count(*) INTO v_posted, v_seq
      FROM customer_ledger_entries
     WHERE order_id = NEW.id AND entry_type IN ('order_charge', 'order_reversal', 'weight_adjustment');
    v_posted := v_posted + coalesce(NEW.ledger_baseline, 0);
    v_delta := round(v_target - v_posted, 2);
    IF v_delta = 0 THEN RETURN NEW; END IF;

    IF v_target = 0 THEN
        v_type := 'order_reversal';
        v_reason := 'order ' || NEW.status;
    ELSE
        v_type := 'order_charge';
        v_reason := CASE WHEN TG_OP = 'INSERT' THEN 'order created'
                         WHEN v_posted = 0 THEN 'order re-activated (' || NEW.status || ')'
                         ELSE 'order amount changed' END;
    END IF;

    INSERT INTO customer_ledger_entries (tenant_id, customer_number, entry_type, amount, order_id, source_key, reason, created_by)
    VALUES (NEW.tenant_id, NEW.customer_number, v_type, v_delta, NEW.id,
            'order:' || NEW.id || ':' || (v_seq + 1), v_reason, app_user_id());
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS orders_ledger_sync ON orders;
CREATE TRIGGER orders_ledger_sync AFTER INSERT OR UPDATE OF status, total_amount, due_added ON orders
    FOR EACH ROW EXECUTE FUNCTION sync_order_ledger();

CREATE OR REPLACE FUNCTION post_payment_ledger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE v_number VARCHAR(50); v_tenant UUID;
BEGIN
    IF NOT ledger_is_live() OR NEW.kind NOT IN ('payment', 'adjustment') OR coalesce(NEW.amount, 0) = 0 THEN
        RETURN NEW;
    END IF;
    SELECT customer_number, tenant_id INTO v_number, v_tenant FROM orders WHERE id = NEW.order_id;
    INSERT INTO customer_ledger_entries (tenant_id, customer_number, entry_type, amount, order_id, payment_id, source_key, reason, created_by)
    VALUES (v_tenant, v_number,
            CASE WHEN NEW.kind = 'adjustment' THEN 'payment_adjustment' ELSE 'payment' END,
            -NEW.amount, NEW.order_id, NEW.id, 'payment:' || NEW.id,
            coalesce(NEW.reason, CASE WHEN NEW.kind = 'adjustment' THEN 'payment correction' END),
            coalesce(NEW.created_by, app_user_id()));
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS order_payments_ledger ON order_payments;
CREATE TRIGGER order_payments_ledger AFTER INSERT ON order_payments
    FOR EACH ROW EXECUTE FUNCTION post_payment_ledger();

-- Stock per variant (when variants carry a "stock" value) or one product-level row (variant NULL).
-- Variant naming matches the stock engine in db.js (name, "type: value", value, type, sku, "Variant n").
CREATE OR REPLACE FUNCTION product_stock_map(p_stock NUMERIC, p_variants JSONB)
RETURNS TABLE (variant_name TEXT, quantity NUMERIC)
LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
    v_items JSONB;
    v_has   BOOLEAN;
BEGIN
    v_items := CASE WHEN jsonb_typeof(p_variants) = 'array' THEN p_variants
                    WHEN jsonb_typeof(p_variants) = 'object' AND jsonb_typeof(p_variants -> 'items') = 'array' THEN p_variants -> 'items'
                    ELSE '[]'::jsonb END;
    SELECT EXISTS (
        SELECT 1 FROM jsonb_array_elements(v_items) e(v)
         WHERE jsonb_typeof(v) = 'object' AND v ? 'stock' AND jsonb_typeof(v -> 'stock') <> 'null' AND (v ->> 'stock') <> ''
    ) INTO v_has;
    IF NOT v_has THEN
        RETURN QUERY SELECT NULL::text, round(coalesce(p_stock, 0), 3);
        RETURN;
    END IF;
    RETURN QUERY
        SELECT btrim(coalesce(
                   nullif(btrim(v ->> 'name'), ''),
                   CASE WHEN nullif(v ->> 'type', '') IS NOT NULL AND nullif(v ->> 'value', '') IS NOT NULL
                        THEN (v ->> 'type') || ': ' || (v ->> 'value') END,
                   nullif(v ->> 'value', ''), nullif(v ->> 'type', ''), nullif(v ->> 'sku', ''),
                   'Variant ' || ord)),
               round(safe_numeric(v ->> 'stock'), 3)
          FROM jsonb_array_elements(v_items) WITH ORDINALITY e(v, ord)
         WHERE jsonb_typeof(v) = 'object' AND v ? 'stock' AND jsonb_typeof(v -> 'stock') <> 'null' AND (v ->> 'stock') <> '';
END $$;

CREATE OR REPLACE FUNCTION sync_stock_movements() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_type   TEXT := coalesce(nullif(current_setting('app.stock_movement', true), ''), 'catalog_sync');
    v_reason TEXT := nullif(current_setting('app.stock_reason', true), '');
    v_order  INTEGER;
    r RECORD;
BEGIN
    IF NOT ledger_is_live() THEN RETURN coalesce(NEW, OLD); END IF;
    BEGIN v_order := nullif(current_setting('app.stock_order_id', true), '')::integer;
    EXCEPTION WHEN others THEN v_order := NULL; END;
    IF v_type = 'manual_adjustment' AND v_reason IS NULL THEN v_reason := 'catalog edit'; END IF;
    IF TG_OP = 'DELETE' THEN v_type := 'catalog_sync'; v_reason := 'product deleted'; END IF;

    FOR r IN
        WITH n AS (SELECT * FROM product_stock_map(
                       CASE WHEN TG_OP = 'DELETE' THEN 0 ELSE NEW.stock_quantity END,
                       CASE WHEN TG_OP = 'DELETE' THEN '[]'::jsonb ELSE NEW.variants END)),
             o AS (SELECT * FROM product_stock_map(
                       CASE WHEN TG_OP = 'INSERT' THEN 0 ELSE OLD.stock_quantity END,
                       CASE WHEN TG_OP = 'INSERT' THEN '[]'::jsonb ELSE OLD.variants END))
        SELECT coalesce(n.variant_name, o.variant_name) AS variant_name,
               coalesce(n.quantity, 0) - coalesce(o.quantity, 0) AS delta
          -- '' stands for the product-level row (variant names are never empty, see product_stock_map)
          FROM n FULL OUTER JOIN o ON coalesce(n.variant_name, '') = coalesce(o.variant_name, '')
    LOOP
        CONTINUE WHEN r.delta = 0;
        INSERT INTO stock_movements (tenant_id, product_id, product_name, variant_name, movement_type, quantity, order_id, reason, created_by)
        VALUES (coalesce(NEW.tenant_id, OLD.tenant_id), coalesce(NEW.id, OLD.id), coalesce(NEW.name, OLD.name),
                r.variant_name, v_type, r.delta, v_order, v_reason, app_user_id());
    END LOOP;
    RETURN coalesce(NEW, OLD);
END $$;

DROP TRIGGER IF EXISTS catalog_stock_sync ON intelligent_product_catalog;
CREATE TRIGGER catalog_stock_sync AFTER INSERT OR DELETE OR UPDATE OF stock_quantity, variants ON intelligent_product_catalog
    FOR EACH ROW EXECUTE FUNCTION sync_stock_movements();

-- Down Migration
DROP TRIGGER IF EXISTS catalog_stock_sync ON intelligent_product_catalog;
DROP FUNCTION IF EXISTS sync_stock_movements();
DROP FUNCTION IF EXISTS product_stock_map(NUMERIC, JSONB);
DROP TRIGGER IF EXISTS order_payments_ledger ON order_payments;
DROP FUNCTION IF EXISTS post_payment_ledger();
DROP TRIGGER IF EXISTS orders_ledger_sync ON orders;
DROP FUNCTION IF EXISTS sync_order_ledger();
DROP FUNCTION IF EXISTS app_user_id();
DROP FUNCTION IF EXISTS order_ledger_target(TEXT, NUMERIC, NUMERIC);
DROP FUNCTION IF EXISTS safe_numeric(TEXT);
DROP FUNCTION IF EXISTS ledger_is_live();
ALTER TABLE stock_movements DROP CONSTRAINT IF EXISTS stock_movement_type_chk;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movement_type_chk CHECK (movement_type IN (
    'opening', 'order_deduct', 'order_return', 'weight_adjustment', 'purchase', 'manual_adjustment'));
ALTER TABLE orders DROP COLUMN IF EXISTS ledger_baseline;
DROP TABLE IF EXISTS ledger_state;
