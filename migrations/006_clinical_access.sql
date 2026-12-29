ALTER TABLE clients ADD COLUMN IF NOT EXISTS caregiver_access_key TEXT NOT NULL DEFAULT '';
ALTER TABLE stories ADD COLUMN IF NOT EXISTS caregiver_access_key TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS auth_security_state (
  key TEXT PRIMARY KEY,
  value INTEGER NOT NULL,
  expires_at BIGINT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_auth_security_state_expiry ON auth_security_state(expires_at);
