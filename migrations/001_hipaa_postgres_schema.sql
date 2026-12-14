-- Effective Behavioral Approach (EBA) — Production HIPAA PostgreSQL 16 Schema
-- Version: 001_hipaa_postgres_schema
-- Designed for Google Cloud SQL for PostgreSQL (Private VPC, AES-256 at rest, TLS 1.3 in transit, PITR backups)

CREATE TABLE IF NOT EXISTS schema_migrations (
  version TEXT PRIMARY KEY,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS clinics (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE,
  owner_email TEXT DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  plan_tier TEXT NOT NULL DEFAULT 'growth',
  billing_cycle TEXT NOT NULL DEFAULT 'annual',
  onboarding_status TEXT NOT NULL DEFAULT 'pilot',
  baa_status TEXT NOT NULL DEFAULT 'pending',
  current_period_end TEXT DEFAULT '',
  license_id BIGINT,
  created_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS users (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT UNIQUE NOT NULL,
  pw TEXT NOT NULL,
  role TEXT NOT NULL,
  firebase_uid TEXT DEFAULT '',
  created_at TEXT DEFAULT '',
  clinic_id BIGINT NOT NULL DEFAULT 1,
  mfa_enabled INTEGER NOT NULL DEFAULT 0,
  mfa_secret TEXT DEFAULT '',
  mfa_recovery_hashes TEXT DEFAULT '[]',
  password_updated_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_users_clinic ON users(clinic_id);
CREATE INDEX IF NOT EXISTS idx_users_email ON users(email);

-- HIPAA §164.312(a)(2)(iii) Server-Side Revocable Sessions & 15-Minute Automatic Logoff
CREATE TABLE IF NOT EXISTS user_sessions (
  jti TEXT PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  revoked_at TEXT DEFAULT '',
  ip_address TEXT DEFAULT '',
  user_agent TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_user_sessions_clinic ON user_sessions(clinic_id);

CREATE TABLE IF NOT EXISTS clients (
  id BIGSERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  dob TEXT DEFAULT '',
  diagnosis TEXT DEFAULT '',
  guardian TEXT DEFAULT '',
  school TEXT DEFAULT '',
  emergency TEXT DEFAULT '',
  insurance TEXT DEFAULT '',
  reinforcers TEXT DEFAULT '',
  sensory TEXT DEFAULT '',
  triggers TEXT DEFAULT '',
  communication TEXT DEFAULT '',
  crisis_plan TEXT DEFAULT '',
  address TEXT DEFAULT '',
  meeting_point TEXT DEFAULT '',
  parent_id BIGINT,
  clinic_id BIGINT NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_clients_clinic ON clients(clinic_id);

CREATE TABLE IF NOT EXISTS assignments (
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (client_id, user_id)
);

CREATE TABLE IF NOT EXISTS goals (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  baseline INTEGER DEFAULT 0,
  target INTEGER DEFAULT 80,
  status TEXT DEFAULT 'active',
  domain TEXT DEFAULT 'DTT / Skill Acquisition',
  prompt_strategy TEXT DEFAULT 'Least-to-Most',
  scoring_rule TEXT DEFAULT 'independent_only',
  mastery_sessions INTEGER DEFAULT 3,
  operational_definition TEXT DEFAULT '',
  onset_criteria TEXT DEFAULT '',
  offset_criteria TEXT DEFAULT '',
  examples TEXT DEFAULT '',
  non_examples TEXT DEFAULT '',
  measurement_type TEXT DEFAULT 'trial_by_trial',
  secondary_measurement TEXT DEFAULT '',
  data_fields_json TEXT DEFAULT '[]',
  linked_finding_id BIGINT,
  approved_by TEXT DEFAULT '',
  approved_at TEXT DEFAULT '',
  configured_prompts TEXT DEFAULT 'I,V,G'
);
CREATE INDEX IF NOT EXISTS idx_goals_client ON goals(client_id);

CREATE TABLE IF NOT EXISTS plans (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  behavior TEXT,
  data TEXT,
  status TEXT DEFAULT 'draft',
  approved_by TEXT
);
CREATE INDEX IF NOT EXISTS idx_plans_client ON plans(client_id);

CREATE TABLE IF NOT EXISTS stories (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  inputs TEXT,
  content TEXT,
  status TEXT DEFAULT 'draft',
  approved_by TEXT,
  token TEXT,
  expires_at TEXT DEFAULT '',
  access_pin TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_stories_client ON stories(client_id);
CREATE INDEX IF NOT EXISTS idx_stories_token ON stories(token);

CREATE TABLE IF NOT EXISTS appointments (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  bcba_id BIGINT,
  bcba_attending INTEGER DEFAULT 0,
  bcba_attend_start TEXT DEFAULT '',
  bcba_attend_end TEXT DEFAULT '',
  bcba_attend_mode TEXT DEFAULT 'In-Person',
  bcba_attend_note TEXT DEFAULT '',
  bcba_confirmed_at TEXT DEFAULT '',
  start TEXT,
  "end" TEXT,
  role TEXT,
  setting TEXT,
  status TEXT DEFAULT 'scheduled',
  series_id TEXT DEFAULT '',
  series_meta_json TEXT DEFAULT '{}',
  buffer_min INTEGER DEFAULT 0,
  address TEXT DEFAULT '',
  location_detail TEXT DEFAULT '',
  meeting_point TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  created_by TEXT DEFAULT '',
  created_at TEXT DEFAULT '',
  updated_by TEXT DEFAULT '',
  updated_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_appointments_client ON appointments(client_id);
CREATE INDEX IF NOT EXISTS idx_appointments_series ON appointments(series_id);

CREATE TABLE IF NOT EXISTS meta (
  id BIGSERIAL PRIMARY KEY,
  key TEXT UNIQUE NOT NULL,
  value_json TEXT DEFAULT '{}',
  updated_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS sessions (
  id BIGSERIAL PRIMARY KEY,
  appointment_id BIGINT,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  start TEXT,
  "end" TEXT,
  units INTEGER DEFAULT 0,
  note TEXT DEFAULT '',
  note_status TEXT DEFAULT 'none',
  signed_by TEXT,
  submitted_by TEXT,
  rbt_signed_at TEXT,
  bcba_signed_at TEXT,
  attendance_status TEXT DEFAULT 'Completed',
  barriers TEXT DEFAULT '',
  breaks_count INTEGER DEFAULT 0,
  break_started_at TEXT DEFAULT '',
  pauses_count INTEGER DEFAULT 0,
  pause_started_at TEXT DEFAULT '',
  total_break_sec INTEGER DEFAULT 0,
  total_pause_sec INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_sessions_client ON sessions(client_id);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);

CREATE TABLE IF NOT EXISTS trials (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  goal_id BIGINT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  level TEXT,
  ts TEXT,
  trial_type TEXT DEFAULT 'acquisition',
  notes TEXT DEFAULT '',
  user_id BIGINT,
  observed_at TEXT DEFAULT '',
  recorded_at TEXT DEFAULT '',
  original_value_json TEXT DEFAULT '',
  edit_history_json TEXT DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_trials_session ON trials(session_id);
CREATE INDEX IF NOT EXISTS idx_trials_goal ON trials(goal_id);

CREATE TABLE IF NOT EXISTS authorizations (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  code TEXT,
  authorized INTEGER DEFAULT 0,
  used INTEGER DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_authorizations_client ON authorizations(client_id);

CREATE TABLE IF NOT EXISTS abc_logs (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  session_id BIGINT,
  user_id BIGINT,
  ts TEXT,
  antecedent TEXT,
  behavior TEXT,
  consequence TEXT,
  perceived_function TEXT,
  notes TEXT,
  setting TEXT DEFAULT 'School',
  activity TEXT DEFAULT 'Structured Tabletop',
  people_present TEXT DEFAULT 'RBT, Peer',
  intensity TEXT DEFAULT 'Moderate',
  duration_sec INTEGER DEFAULT 0,
  start_ts TEXT DEFAULT '',
  end_ts TEXT DEFAULT '',
  observed_at TEXT DEFAULT '',
  recorded_at TEXT DEFAULT '',
  original_value_json TEXT DEFAULT '',
  edit_history_json TEXT DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_abc_client ON abc_logs(client_id);

CREATE TABLE IF NOT EXISTS supervision_logs (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT,
  bcba_id BIGINT,
  rbt_id BIGINT,
  session_id BIGINT,
  ts TEXT,
  minutes INTEGER DEFAULT 0,
  type TEXT,
  notes TEXT
);

CREATE TABLE IF NOT EXISTS behavior_programs (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  name TEXT,
  definition TEXT,
  measurement_type TEXT DEFAULT 'frequency',
  function_hypothesis TEXT DEFAULT 'Escape',
  intensity_criteria TEXT,
  onset_criteria TEXT DEFAULT '',
  offset_criteria TEXT DEFAULT '',
  examples TEXT DEFAULT '',
  non_examples TEXT DEFAULT '',
  baseline_data TEXT DEFAULT '',
  baseline_rate DOUBLE PRECISION DEFAULT 0,
  target_rate DOUBLE PRECISION DEFAULT 0,
  reduction_goal TEXT DEFAULT '',
  replacement_skill_goal TEXT DEFAULT '',
  mastery_criteria TEXT DEFAULT '',
  measurement_methods_json TEXT DEFAULT '[]',
  version INTEGER DEFAULT 1,
  version_history_json TEXT DEFAULT '[]',
  updated_at TEXT DEFAULT '',
  updated_by TEXT DEFAULT '',
  status TEXT DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_behavior_programs_client ON behavior_programs(client_id);

CREATE TABLE IF NOT EXISTS behavior_events (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  session_id BIGINT,
  behavior_id BIGINT,
  behavior_name TEXT,
  user_id BIGINT,
  ts TEXT,
  measurement_type TEXT DEFAULT 'frequency',
  count INTEGER DEFAULT 1,
  duration_sec INTEGER DEFAULT 0,
  latency_sec INTEGER DEFAULT 0,
  irt_sec INTEGER DEFAULT 0,
  interval_total INTEGER DEFAULT 0,
  interval_occurred INTEGER DEFAULT 0,
  intensity TEXT DEFAULT 'Moderate',
  setting TEXT DEFAULT 'School',
  activity TEXT DEFAULT 'Structured Tabletop',
  people_present TEXT DEFAULT 'RBT, Peer',
  notes TEXT DEFAULT '',
  definition_version INTEGER DEFAULT 1,
  definition_snapshot TEXT DEFAULT '',
  start_ts TEXT DEFAULT '',
  end_ts TEXT DEFAULT '',
  observed_at TEXT DEFAULT '',
  recorded_at TEXT DEFAULT '',
  original_value_json TEXT DEFAULT '',
  edit_history_json TEXT DEFAULT '[]'
);
CREATE INDEX IF NOT EXISTS idx_behavior_events_session ON behavior_events(session_id);
CREATE INDEX IF NOT EXISTS idx_behavior_events_client ON behavior_events(client_id);

CREATE TABLE IF NOT EXISTS session_events (
  id BIGSERIAL PRIMARY KEY,
  session_id BIGINT,
  client_id BIGINT,
  user_id BIGINT,
  event_type TEXT DEFAULT 'BEHAVIOR_EVENT',
  ref_entity_type TEXT DEFAULT '',
  ref_entity_id BIGINT,
  label TEXT DEFAULT '',
  start_ts TEXT DEFAULT '',
  end_ts TEXT DEFAULT '',
  duration_sec INTEGER DEFAULT 0,
  observed_at TEXT DEFAULT '',
  recorded_at TEXT DEFAULT '',
  notes TEXT DEFAULT '',
  value_json TEXT DEFAULT '{}',
  original_value_json TEXT DEFAULT '{}',
  edit_history_json TEXT DEFAULT '[]',
  meta_json TEXT DEFAULT '{}',
  user_name TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_session_events_session ON session_events(session_id);

CREATE TABLE IF NOT EXISTS task_analyses (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  title TEXT,
  chaining_type TEXT DEFAULT 'Forward Chaining',
  steps_json TEXT DEFAULT '[]',
  logs_json TEXT DEFAULT '[]',
  status TEXT DEFAULT 'active'
);

CREATE TABLE IF NOT EXISTS fidelity_ioa_logs (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT,
  session_id BIGINT,
  bcba_id BIGINT,
  rbt_id BIGINT,
  ts TEXT,
  log_type TEXT DEFAULT 'both',
  fidelity_pct INTEGER DEFAULT 100,
  ioa_pct INTEGER DEFAULT 100,
  data_json TEXT DEFAULT '{}',
  notes TEXT DEFAULT ''
);

-- HIPAA §164.312(b) Immutable Append-Only Audit Log Table (6-Year Retention)
CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGSERIAL PRIMARY KEY,
  ts TEXT NOT NULL,
  clinic_id BIGINT NOT NULL DEFAULT 0,
  user_id BIGINT,
  user_name TEXT,
  user_role TEXT DEFAULT '',
  client_id BIGINT,
  session_id BIGINT,
  entity_type TEXT,
  entity_id BIGINT,
  action TEXT NOT NULL,
  outcome TEXT NOT NULL DEFAULT 'SUCCESS',
  phi_access INTEGER NOT NULL DEFAULT 0,
  ip_address TEXT DEFAULT '',
  user_agent TEXT DEFAULT '',
  details TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_audit_logs_clinic_ts ON audit_logs(clinic_id, ts DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_client ON audit_logs(client_id);

-- Enforce Append-Only Immutability on HIPAA audit_logs at the Database Level
CREATE OR REPLACE FUNCTION prevent_audit_log_mutation() RETURNS TRIGGER AS $$
BEGIN
  RAISE EXCEPTION 'HIPAA Security Rule §164.312(b): audit_logs records are append-only and cannot be modified or deleted.';
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_audit_logs_immutable ON audit_logs;
CREATE TRIGGER trg_audit_logs_immutable
  BEFORE UPDATE OR DELETE ON audit_logs
  FOR EACH ROW EXECUTE FUNCTION prevent_audit_log_mutation();

CREATE TABLE IF NOT EXISTS leads (
  id BIGSERIAL PRIMARY KEY,
  name TEXT,
  email TEXT,
  phone TEXT,
  clinic_name TEXT,
  caseload_size TEXT,
  current_software TEXT,
  message TEXT,
  status TEXT DEFAULT 'new',
  notes TEXT DEFAULT '',
  created_at TEXT
);

CREATE TABLE IF NOT EXISTS facility_models (
  id BIGSERIAL PRIMARY KEY,
  name TEXT,
  subtitle TEXT,
  is_default INTEGER DEFAULT 0,
  config_json TEXT DEFAULT '{}',
  updated_at TEXT
);

CREATE TABLE IF NOT EXISTS facility_signups (
  id BIGSERIAL PRIMARY KEY,
  child_name TEXT,
  age INTEGER,
  diagnosis TEXT,
  tier TEXT,
  weekly_hours INTEGER,
  payer TEXT,
  cohort TEXT,
  gym_track TEXT,
  enrollment_status TEXT DEFAULT 'committed',
  target_month INTEGER DEFAULT 1,
  notes TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS clinic_licenses (
  id BIGSERIAL PRIMARY KEY,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  clinic_name TEXT,
  contact_name TEXT,
  contact_email TEXT,
  tier TEXT DEFAULT 'growth',
  status TEXT DEFAULT 'active',
  license_key TEXT UNIQUE,
  base_fee INTEGER DEFAULT 599,
  max_clients INTEGER DEFAULT 40,
  per_client_fee INTEGER DEFAULT 15,
  max_seats INTEGER DEFAULT 20,
  per_seat_fee INTEGER DEFAULT 24,
  billing_cycle TEXT DEFAULT 'annual',
  is_primary INTEGER DEFAULT 0,
  issued_at TEXT,
  expires_at TEXT,
  msa_signed_by TEXT DEFAULT '',
  msa_signed_at TEXT DEFAULT '',
  baa_signed_by TEXT DEFAULT '',
  baa_signed_at TEXT DEFAULT '',
  eula_accepted_by TEXT DEFAULT '',
  eula_accepted_at TEXT DEFAULT '',
  notes TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_clinic_licenses_clinic ON clinic_licenses(clinic_id);

CREATE TABLE IF NOT EXISTS staff_invites (
  id BIGSERIAL PRIMARY KEY,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  email TEXT NOT NULL,
  name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'RBT',
  token TEXT UNIQUE NOT NULL,
  invited_by TEXT DEFAULT '',
  expires_at TEXT DEFAULT '',
  accepted_at TEXT DEFAULT '',
  created_at TEXT DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_staff_invites_clinic ON staff_invites(clinic_id);

CREATE TABLE IF NOT EXISTS client_assessments (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assessment_ref_id TEXT,
  assessment_name TEXT,
  edition TEXT DEFAULT '',
  assessor_name TEXT DEFAULT '',
  assessor_role TEXT DEFAULT 'BCBA',
  assessment_date TEXT DEFAULT '',
  report_date TEXT DEFAULT '',
  status TEXT DEFAULT 'Completed',
  notes TEXT DEFAULT '',
  created_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS assessment_findings (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  assessment_id BIGINT,
  assessment_name TEXT,
  domain TEXT,
  finding_text TEXT,
  result_value TEXT DEFAULT '',
  evidence_source TEXT DEFAULT '',
  context TEXT DEFAULT '',
  strengths TEXT DEFAULT '',
  support_needs TEXT DEFAULT '',
  missing_info_flag TEXT DEFAULT '',
  priority_status TEXT DEFAULT 'priority_goal',
  entered_by TEXT DEFAULT '',
  created_at TEXT DEFAULT ''
);

CREATE TABLE IF NOT EXISTS smart_goal_drafts (
  id BIGSERIAL PRIMARY KEY,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  finding_id BIGINT,
  goal_type TEXT DEFAULT 'skill_acquisition',
  raw_goal_text TEXT DEFAULT '',
  refined_goal_text TEXT DEFAULT '',
  domain TEXT DEFAULT 'Skill Acquisition',
  operational_definition TEXT DEFAULT '',
  onset_criteria TEXT DEFAULT '',
  offset_criteria TEXT DEFAULT '',
  episode_rule TEXT DEFAULT '',
  examples TEXT DEFAULT '',
  non_examples TEXT DEFAULT '',
  exclusions TEXT DEFAULT '',
  primary_measurement TEXT DEFAULT 'trial_by_trial',
  secondary_measurement TEXT DEFAULT '',
  measurement_rationale TEXT DEFAULT '',
  data_fields_json TEXT DEFAULT '[]',
  sample_rows_json TEXT DEFAULT '[]',
  clarity_json TEXT DEFAULT '{}',
  baseline_data TEXT DEFAULT '',
  mastery_criteria TEXT DEFAULT '',
  status TEXT DEFAULT 'draft',
  created_by TEXT DEFAULT '',
  approved_by TEXT DEFAULT '',
  approved_at TEXT DEFAULT '',
  activated_entity_type TEXT DEFAULT '',
  activated_entity_id BIGINT,
  created_at TEXT DEFAULT ''
);
