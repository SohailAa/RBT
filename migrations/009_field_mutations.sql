CREATE TABLE IF NOT EXISTS field_mutations (
  clinic_id BIGINT NOT NULL,
  actor_id BIGINT NOT NULL,
  operation TEXT NOT NULL,
  request_key TEXT NOT NULL,
  body_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (clinic_id, actor_id, operation, request_key)
);
CREATE INDEX IF NOT EXISTS idx_field_mutations_created_at ON field_mutations(created_at);
