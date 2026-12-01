-- Up Migration
-- Audit trail for deleted chat messages (Phase 1 of the message-section hardening).
--
-- "Delete for everyone" used to remove the row with no trace of who deleted what. The row is still
-- removed from `messages` (so no query anywhere has to learn a "deleted" flag), but a full copy is
-- kept here with who deleted it, when, and how (single message / bulk delete / failed-send retry).

CREATE TABLE IF NOT EXISTS message_deletions (
    id           BIGSERIAL PRIMARY KEY,
    message_id   INTEGER,
    number       VARCHAR(60),
    whatsapp_id  VARCHAR(100),
    message      JSONB        NOT NULL,
    reason       VARCHAR(20)  NOT NULL DEFAULT 'delete',
    deleted_by   VARCHAR(64),
    deleted_at   TIMESTAMPTZ  NOT NULL DEFAULT NOW(),
    CONSTRAINT message_deletions_reason_chk CHECK (reason IN ('delete', 'bulk_delete', 'retry'))
);
CREATE INDEX IF NOT EXISTS idx_message_deletions_number ON message_deletions (number, deleted_at DESC);

-- Down Migration
DROP TABLE IF EXISTS message_deletions;
