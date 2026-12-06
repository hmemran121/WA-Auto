-- Up Migration
-- Product specs (2026-12-06): intelligent_product_catalog.technical_attributes back to TEXT.
-- It was TEXT in SQLite and became JSONB in the PostgreSQL move, but every writer (AI Brain product form,
-- crawler, scraper) sends plain text such as "Fit: Slim | Stretch: Low" and the AI Brain page shows it as
-- text. As JSONB, any product saved with specs, or without them (the '' default), was rejected, and the '{}'
-- default reached the page as an object.
-- Conversion: '{}' / '[]' / 'null' / '""' (the defaults) → NULL; a JSON string → its text; any other JSON
-- value → its JSON text (nothing is lost).

ALTER TABLE intelligent_product_catalog ALTER COLUMN technical_attributes DROP DEFAULT;
ALTER TABLE intelligent_product_catalog ALTER COLUMN technical_attributes TYPE TEXT USING (
    CASE
        WHEN technical_attributes IS NULL
          OR technical_attributes IN ('{}'::jsonb, '[]'::jsonb, 'null'::jsonb, '""'::jsonb) THEN NULL
        WHEN jsonb_typeof(technical_attributes) = 'string' THEN technical_attributes #>> '{}'
        ELSE technical_attributes::text
    END
);

-- Down Migration
ALTER TABLE intelligent_product_catalog ALTER COLUMN technical_attributes TYPE JSONB USING (
    CASE WHEN technical_attributes IS NULL OR technical_attributes = '' THEN '{}'::jsonb ELSE to_jsonb(technical_attributes) END
);
ALTER TABLE intelligent_product_catalog ALTER COLUMN technical_attributes SET DEFAULT '{}'::jsonb;
