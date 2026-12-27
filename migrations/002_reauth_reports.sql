-- 002_reauth_reports.sql
-- Persistent per-client Progress Report & Reassessment Treatment Plan Update history

CREATE TABLE IF NOT EXISTS reauth_reports (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  report_type TEXT NOT NULL DEFAULT 'reassessment_update',
  title TEXT NOT NULL DEFAULT '',
  report_date TEXT NOT NULL DEFAULT '',
  period_start TEXT NOT NULL DEFAULT '',
  period_end TEXT NOT NULL DEFAULT '',
  next_review_date TEXT NOT NULL DEFAULT '',
  assessment_tool TEXT NOT NULL DEFAULT 'ABLLS-R',
  status TEXT NOT NULL DEFAULT 'draft',
  bcba_signed_by TEXT NOT NULL DEFAULT '',
  bcba_signed_at TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  data_json TEXT NOT NULL DEFAULT '{}'
);

CREATE INDEX IF NOT EXISTS idx_reauth_reports_client_clinic
  ON reauth_reports (clinic_id, client_id, report_date DESC, id DESC);
