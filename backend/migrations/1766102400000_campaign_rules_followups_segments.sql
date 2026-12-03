-- Up Migration
-- Campaign rules, follow-ups and rule-based groups (2026-12-03).
--  * campaigns.policy: a campaign's own rules on top of Settings › Campaign Rules (frequency cap, safety)
--  * follow-up sequences: steps (condition, wait, message, media) sent automatically to recipients of a
--    campaign who did not reply / did not read; each follow-up run is a campaign of its own (parent_campaign_id)
--  * campaign_recipients.followup_*: how far each recipient is in the sequence, and why it stopped
--  * groups.rules: a group whose members are computed from rules (tags, stage, campaign replies, orders, …)

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS policy JSONB;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS parent_campaign_id INTEGER REFERENCES campaigns(id) ON DELETE SET NULL;
ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS followup_step INTEGER;

CREATE TABLE IF NOT EXISTS followup_sequences (
    id           SERIAL PRIMARY KEY,
    name         VARCHAR(150) NOT NULL,
    enabled      BOOLEAN NOT NULL DEFAULT true,
    steps        JSONB NOT NULL DEFAULT '[]'::jsonb,
    stop_on      JSONB NOT NULL DEFAULT '{"reply": true, "order": true}'::jsonb,
    created_by   UUID,
    created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS followup_sequence_id INTEGER REFERENCES followup_sequences(id) ON DELETE SET NULL;

ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS followup_step INTEGER NOT NULL DEFAULT 0;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS followup_last_at TIMESTAMPTZ;
ALTER TABLE campaign_recipients ADD COLUMN IF NOT EXISTS followup_stopped VARCHAR(30);

CREATE INDEX IF NOT EXISTS campaigns_followup_seq_idx ON campaigns (followup_sequence_id) WHERE followup_sequence_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS campaigns_parent_idx ON campaigns (parent_campaign_id) WHERE parent_campaign_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS orders_customer_created_idx ON orders (customer_number, created_at DESC);

ALTER TABLE groups ADD COLUMN IF NOT EXISTS rules JSONB;

-- Down Migration
ALTER TABLE groups DROP COLUMN IF EXISTS rules;
DROP INDEX IF EXISTS orders_customer_created_idx;
DROP INDEX IF EXISTS campaigns_parent_idx;
DROP INDEX IF EXISTS campaigns_followup_seq_idx;
ALTER TABLE campaign_recipients DROP COLUMN IF EXISTS followup_stopped;
ALTER TABLE campaign_recipients DROP COLUMN IF EXISTS followup_last_at;
ALTER TABLE campaign_recipients DROP COLUMN IF EXISTS followup_step;
ALTER TABLE campaigns DROP COLUMN IF EXISTS followup_sequence_id;
DROP TABLE IF EXISTS followup_sequences;
ALTER TABLE campaigns DROP COLUMN IF EXISTS followup_step;
ALTER TABLE campaigns DROP COLUMN IF EXISTS parent_campaign_id;
ALTER TABLE campaigns DROP COLUMN IF EXISTS policy;
