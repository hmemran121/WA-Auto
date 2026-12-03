-- Up Migration
-- Send blocklist (2026-12-03): numbers campaigns must skip.
--   opt_out          the customer replied STOP / "মেসেজ দিবেন না" (permanent until staff removes it)
--   not_on_whatsapp  WhatsApp said the number has no account (re-checked after 60 days)
--   manual           added by staff
-- Only campaigns read it: a customer who writes to us first is still answered normally.

CREATE TABLE IF NOT EXISTS send_blocklist (
    phone      VARCHAR(30) PRIMARY KEY,
    reason     VARCHAR(20) NOT NULL CHECK (reason IN ('opt_out', 'not_on_whatsapp', 'manual')),
    note       TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS send_blocklist_reason_idx ON send_blocklist (reason, updated_at DESC);

-- Down Migration
DROP TABLE IF EXISTS send_blocklist;
