-- Up Migration
-- Phase A-2: refresh-token rotation with reuse detection.
--   refresh_token_hash           current valid refresh token (sha256)
--   previous_refresh_token_hash  the token it replaced; presenting it again within the grace window
--                                (parallel refresh from two tabs) is rejected without revoking,
--                                after the window it is treated as token theft (all sessions revoked)
ALTER TABLE user_sessions
    ADD COLUMN IF NOT EXISTS previous_refresh_token_hash VARCHAR(255),
    ADD COLUMN IF NOT EXISTS rotated_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ,
    ADD COLUMN IF NOT EXISTS revoked_reason VARCHAR(50);

CREATE INDEX IF NOT EXISTS idx_user_sessions_refresh_hash ON user_sessions (refresh_token_hash);
CREATE INDEX IF NOT EXISTS idx_user_sessions_prev_hash ON user_sessions (previous_refresh_token_hash);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions (user_id);

-- Down Migration
DROP INDEX IF EXISTS idx_user_sessions_user;
DROP INDEX IF EXISTS idx_user_sessions_prev_hash;
DROP INDEX IF EXISTS idx_user_sessions_refresh_hash;
ALTER TABLE user_sessions
    DROP COLUMN IF EXISTS revoked_reason,
    DROP COLUMN IF EXISTS last_used_at,
    DROP COLUMN IF EXISTS rotated_at,
    DROP COLUMN IF EXISTS previous_refresh_token_hash;
