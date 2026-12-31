-- 010_hipaa_hardening.sql
-- Hash staff invitation tokens at rest and add production audit/session lookup indexes.
ALTER TABLE staff_invites ADD COLUMN IF NOT EXISTS token_hash TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_staff_invites_token_hash
  ON staff_invites(token_hash)
  WHERE token_hash IS NOT NULL AND token_hash <> '';

CREATE INDEX IF NOT EXISTS idx_audit_logs_clinic_ts
  ON audit_logs(clinic_id, ts DESC);

CREATE INDEX IF NOT EXISTS idx_user_sessions_user_revoked
  ON user_sessions(user_id, revoked_at);
