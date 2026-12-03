-- Up Migration
-- Campaign tracking (2026-12-03): one row per campaign recipient, the single place that says what happened
-- to every number: sent / delivered / read (with times), replied (first reply and time), failed, unconfirmed,
-- skipped (opted out, not on WhatsApp) and opt-outs. Campaigns also keep their own attachments now (the
-- media edited on the campaign screen used to be lost for scheduled campaigns).

ALTER TABLE campaigns ADD COLUMN IF NOT EXISTS attachments JSONB;

CREATE TABLE IF NOT EXISTS campaign_recipients (
    id            BIGSERIAL PRIMARY KEY,
    campaign_id   INTEGER NOT NULL REFERENCES campaigns(id) ON DELETE CASCADE,
    phone         VARCHAR(30) NOT NULL,
    name          VARCHAR(150),
    status        VARCHAR(20) NOT NULL
                  CHECK (status IN ('skipped', 'failed', 'unconfirmed', 'sent', 'delivered', 'read')),
    skip_reason   VARCHAR(30),
    error         TEXT,
    message_id    INTEGER,          -- messages.id (no FK: campaign messages can be bulk-deleted)
    whatsapp_id   VARCHAR(100),
    sent_at       TIMESTAMPTZ,
    delivered_at  TIMESTAMPTZ,
    read_at       TIMESTAMPTZ,
    replied_at    TIMESTAMPTZ,
    first_reply   TEXT,
    reply_count   INTEGER NOT NULL DEFAULT 0,
    opted_out_at  TIMESTAMPTZ,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT campaign_recipients_campaign_phone_uq UNIQUE (campaign_id, phone)
);

CREATE INDEX IF NOT EXISTS campaign_recipients_wa_idx ON campaign_recipients (whatsapp_id) WHERE whatsapp_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS campaign_recipients_phone_sent_idx ON campaign_recipients (phone, sent_at DESC);

-- Down Migration
DROP TABLE IF EXISTS campaign_recipients;
ALTER TABLE campaigns DROP COLUMN IF EXISTS attachments;
