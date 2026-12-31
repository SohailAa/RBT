CREATE TABLE IF NOT EXISTS native_sessions (
  jti TEXT PRIMARY KEY REFERENCES user_sessions(jti) ON DELETE CASCADE,
  access_hash TEXT NOT NULL UNIQUE,
  access_expires_at BIGINT NOT NULL,
  refresh_hash TEXT NOT NULL
);
