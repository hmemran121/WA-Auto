-- Up Migration
-- Phase A / N-2 + N-3: quantities sold and bought by the kg, and order totals, become NUMERIC.
--
-- Pre-check on the live DB (2026-11-27, read-only): orders.total_amount holds 39 plain numbers and
-- 2 '৳'-prefixed strings ('৳1880', '৳2840'); every value converts cleanly with the USING clause below.
-- Run before applying in production (must return 0 rows):
--   SELECT id, total_amount FROM orders
--   WHERE total_amount IS NOT NULL
--     AND regexp_replace(total_amount, '[^0-9.]', '', 'g') !~ '^[0-9]+(\.[0-9]+)?$';
--
-- Catalog price/regular_price/sale_price intentionally stay text: the scraper stores display
-- strings there ('৳ 1,200', ''). Numeric server-side pricing gets its own column in Phase B.

ALTER TABLE intelligent_product_catalog
    ALTER COLUMN stock_quantity TYPE NUMERIC(12,3) USING stock_quantity::numeric,
    ALTER COLUMN stock_quantity SET DEFAULT 0;

ALTER TABLE stock_procurements
    ALTER COLUMN quantity TYPE NUMERIC(12,3) USING quantity::numeric;

ALTER TABLE orders
    ALTER COLUMN total_amount TYPE NUMERIC(15,2)
        USING NULLIF(regexp_replace(total_amount, '[^0-9.]', '', 'g'), '')::numeric,
    ALTER COLUMN total_amount SET DEFAULT 0;

-- Down Migration
-- Restores the previous column types. The '৳' prefix on the two legacy totals is not restored
-- (values stay numerically identical). Quantities are rounded to whole units.
ALTER TABLE orders
    ALTER COLUMN total_amount DROP DEFAULT,
    ALTER COLUMN total_amount TYPE VARCHAR(50) USING total_amount::text;

ALTER TABLE stock_procurements
    ALTER COLUMN quantity TYPE INTEGER USING round(quantity)::integer;

ALTER TABLE intelligent_product_catalog
    ALTER COLUMN stock_quantity TYPE INTEGER USING round(stock_quantity)::integer,
    ALTER COLUMN stock_quantity SET DEFAULT 0;
