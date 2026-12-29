-- 003_hipaa_production_hardening.sql
-- HIPAA real-patient production hardening: schema parity, client archival/retention,
-- staff deactivation, persistent TOTP replay tracking, single-use password reset tokens,
-- mandatory clinic 2FA flag, and shared multi-instance rate-limit / MFA challenge stores.

ALTER TABLE stories ADD COLUMN IF NOT EXISTS read_logs TEXT DEFAULT '[]';

ALTER TABLE clients ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS archived_at TEXT DEFAULT '';
ALTER TABLE clients ADD COLUMN IF NOT EXISTS archived_by TEXT DEFAULT '';
CREATE INDEX IF NOT EXISTS idx_clients_clinic_status ON clients(clinic_id, status);

ALTER TABLE users ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
ALTER TABLE users ADD COLUMN IF NOT EXISTS disabled_at TEXT DEFAULT '';
ALTER TABLE users ADD COLUMN IF NOT EXISTS mfa_last_step BIGINT DEFAULT 0;

ALTER TABLE clinics ADD COLUMN IF NOT EXISTS require_mfa INTEGER NOT NULL DEFAULT 1;

CREATE TABLE IF NOT EXISTS password_reset_tokens (
  token_hash TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  issued_by TEXT DEFAULT '',
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_pw_reset_user ON password_reset_tokens(user_id);

CREATE TABLE IF NOT EXISTS mfa_consumed_challenges (
  cid TEXT PRIMARY KEY,
  expires_at BIGINT NOT NULL
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  hits_json TEXT NOT NULL DEFAULT '[]',
  updated_at BIGINT NOT NULL DEFAULT 0
);
