-- Up Migration
-- A/B testing for campaigns: a campaign that is one half of a split carries the shared
-- ab_group_id and which variant it is (variant_label 'A' / 'B'). Each variant is its own
-- campaigns row (and its own campaign_recipients funnel), so the two are compared in the
-- report via their shared ab_group_id.

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS ab_group_id VARCHAR(40);
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS variant_label VARCHAR(1);

CREATE INDEX IF NOT EXISTS campaigns_ab_group_idx ON campaigns (ab_group_id) WHERE ab_group_id IS NOT NULL;

-- Down Migration
DROP INDEX IF EXISTS campaigns_ab_group_idx;
ALTER TABLE campaigns DROP COLUMN IF EXISTS variant_label;
ALTER TABLE campaigns DROP COLUMN IF EXISTS ab_group_id;
