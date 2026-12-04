-- Up Migration
-- Recurring campaigns (2026-12-04): a scheduled campaign can repeat (every N days, every N weeks on chosen
-- weekdays, every N months), until a date or for a number of times. Each occurrence is a campaign of its own
-- (own report, own frequency-cap counting); occurrences share series_id (the first campaign's id) and are
-- numbered by series_index (0 = the first). When an occurrence starts, the scheduler creates the next one;
-- the unique index makes that safe against double starts.

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS recurrence JSONB;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS series_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS series_index INTEGER;

CREATE INDEX IF NOT EXISTS campaigns_series_idx ON campaigns (series_id) WHERE series_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS campaigns_series_occurrence_uq ON campaigns (series_id, series_index) WHERE series_id IS NOT NULL;

-- Down Migration
DROP INDEX IF EXISTS campaigns_series_occurrence_uq;
DROP INDEX IF EXISTS campaigns_series_idx;
ALTER TABLE campaigns DROP COLUMN IF EXISTS series_index;
ALTER TABLE campaigns DROP COLUMN IF EXISTS series_id;
ALTER TABLE campaigns DROP COLUMN IF EXISTS recurrence;
