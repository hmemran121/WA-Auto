-- Up Migration
-- Phase B-2: unified OrderService support.
--  * intelligent_product_catalog.unit_price: numeric price used for server-side pricing. The
--    price / sale_price text columns stay exactly as the scraper writes them (display strings).
--    unit_price is derived from them when they are a plain amount ("৳1,250", "450", "1250.00 Tk");
--    ranges or text ("500-700", "Call") leave it NULL (no server price, client price accepted).
--    It follows later price-string changes unless the same UPDATE sets unit_price explicitly.
--  * sync_order_ledger(): the app can label a ledger difference (weight_adjustment) and give a
--    reason via set_config('app.ledger_entry_type' / 'app.ledger_reason', ..., true).

CREATE OR REPLACE FUNCTION parse_price_text(p TEXT) RETURNS NUMERIC
LANGUAGE sql IMMUTABLE AS $$
    SELECT CASE
        WHEN p ~* '^\s*(৳|tk\.?|bdt)?\s*[0-9][0-9,]*(\.[0-9]+)?\s*(৳|tk\.?|bdt|/-)?\s*$'
        THEN nullif(regexp_replace(p, '[^0-9.]', '', 'g'), '')::numeric
        ELSE NULL END
$$;

ALTER TABLE intelligent_product_catalog ADD COLUMN IF NOT EXISTS unit_price NUMERIC(15,2);

UPDATE intelligent_product_catalog
   SET unit_price = coalesce(nullif(parse_price_text(sale_price), 0), parse_price_text(price))
 WHERE unit_price IS NULL;

CREATE OR REPLACE FUNCTION derive_unit_price() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        IF NEW.unit_price IS NULL THEN
            NEW.unit_price := coalesce(nullif(parse_price_text(NEW.sale_price), 0), parse_price_text(NEW.price));
        END IF;
    ELSIF (NEW.price IS DISTINCT FROM OLD.price OR NEW.sale_price IS DISTINCT FROM OLD.sale_price)
          AND NEW.unit_price IS NOT DISTINCT FROM OLD.unit_price THEN
        NEW.unit_price := coalesce(nullif(parse_price_text(NEW.sale_price), 0), parse_price_text(NEW.price));
    END IF;
    RETURN NEW;
END $$;

DROP TRIGGER IF EXISTS catalog_unit_price ON intelligent_product_catalog;
CREATE TRIGGER catalog_unit_price BEFORE INSERT OR UPDATE OF price, sale_price, unit_price ON intelligent_product_catalog
    FOR EACH ROW EXECUTE FUNCTION derive_unit_price();

CREATE OR REPLACE FUNCTION sync_order_ledger() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
    v_target NUMERIC;
    v_posted NUMERIC;
    v_delta  NUMERIC;
    v_seq    INTEGER;
    v_type   TEXT;
    v_reason TEXT;
    v_label  TEXT := nullif(current_setting('app.ledger_entry_type', true), '');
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
    ELSIF v_label = 'weight_adjustment' AND v_posted <> 0 THEN
        v_type := 'weight_adjustment';
        v_reason := 'actual weight at manifest';
    ELSE
        v_type := 'order_charge';
        v_reason := CASE WHEN TG_OP = 'INSERT' THEN 'order created'
                         WHEN v_posted = 0 THEN 'order re-activated (' || NEW.status || ')'
                         ELSE 'order amount changed' END;
    END IF;
    v_reason := coalesce(nullif(current_setting('app.ledger_reason', true), ''), v_reason);

    INSERT INTO customer_ledger_entries (tenant_id, customer_number, entry_type, amount, order_id, source_key, reason, created_by)
    VALUES (NEW.tenant_id, NEW.customer_number, v_type, v_delta, NEW.id,
            'order:' || NEW.id || ':' || (v_seq + 1), v_reason, app_user_id());
    RETURN NEW;
END $$;

-- Orders: packaging (ice box) as its own column (fish orders kept it only inside the total/notes),
-- where the order came from, and idempotent creation (double-submit / retried request).
ALTER TABLE orders ADD COLUMN IF NOT EXISTS packaging_charge NUMERIC(15,2) NOT NULL DEFAULT 0;
ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_source VARCHAR(20);
CREATE TABLE IF NOT EXISTS order_create_keys (
    idempotency_key VARCHAR(100) PRIMARY KEY,
    order_id        INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
    created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Down Migration
DROP TABLE IF EXISTS order_create_keys;
ALTER TABLE orders DROP COLUMN IF EXISTS order_source;
ALTER TABLE orders DROP COLUMN IF EXISTS packaging_charge;
DROP TRIGGER IF EXISTS catalog_unit_price ON intelligent_product_catalog;
DROP FUNCTION IF EXISTS derive_unit_price();
ALTER TABLE intelligent_product_catalog DROP COLUMN IF EXISTS unit_price;
DROP FUNCTION IF EXISTS parse_price_text(TEXT);
-- sync_order_ledger() keeps the B-2 definition (it is a superset of B-1b's behaviour).
