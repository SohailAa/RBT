-- 004_clinical_staff_profiles.sql
-- Clinical Staff Profiles, Credential Compliance & Verification Documents
-- Kept strictly separate from client clinical records for RBAC & HIPAA compliance.

CREATE TABLE IF NOT EXISTS staff_profiles (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  staff_code TEXT NOT NULL DEFAULT '',
  job_title TEXT NOT NULL DEFAULT '',
  role_template TEXT NOT NULL DEFAULT 'RBT',
  phone TEXT NOT NULL DEFAULT '',
  employment_status TEXT NOT NULL DEFAULT 'Active',
  employment_type TEXT NOT NULL DEFAULT 'Full-Time',
  hire_date TEXT NOT NULL DEFAULT '',
  work_locations TEXT NOT NULL DEFAULT 'Clinic, Home, School',
  credential_type TEXT NOT NULL DEFAULT 'BACB RBT',
  issuing_org TEXT NOT NULL DEFAULT 'BACB',
  cert_number TEXT NOT NULL DEFAULT '',
  cert_status TEXT NOT NULL DEFAULT 'pending_verification',
  cert_issue_date TEXT NOT NULL DEFAULT '',
  cert_expiration_date TEXT NOT NULL DEFAULT '',
  state_license_number TEXT NOT NULL DEFAULT '',
  state_license_state TEXT NOT NULL DEFAULT '',
  state_license_expiration TEXT NOT NULL DEFAULT '',
  cpr_status TEXT NOT NULL DEFAULT 'pending_verification',
  cpr_expiration_date TEXT NOT NULL DEFAULT '',
  background_status TEXT NOT NULL DEFAULT 'pending_verification',
  background_verified_date TEXT NOT NULL DEFAULT '',
  competency_status TEXT NOT NULL DEFAULT 'pending_verification',
  competency_date TEXT NOT NULL DEFAULT '',
  required_trainings_json TEXT NOT NULL DEFAULT '[]',
  npi_number TEXT NOT NULL DEFAULT '',
  payer_enrollment_status TEXT NOT NULL DEFAULT 'not_required',
  payer_enrollment_effective_date TEXT NOT NULL DEFAULT '',
  payer_notes TEXT NOT NULL DEFAULT '',
  supervising_bcba_id BIGINT,
  primary_service_code TEXT NOT NULL DEFAULT '97153',
  approved_service_codes TEXT NOT NULL DEFAULT '97153',
  supervision_requirement_pct INTEGER NOT NULL DEFAULT 5,
  supervision_requirement_note TEXT NOT NULL DEFAULT 'Configured by agency (5% BACB monthly minimum)',
  caseload_capacity INTEGER NOT NULL DEFAULT 4,
  verified_by TEXT NOT NULL DEFAULT '',
  verified_at TEXT NOT NULL DEFAULT '',
  verification_note TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_staff_profiles_clinic_user
  ON staff_profiles (clinic_id, user_id);

CREATE INDEX IF NOT EXISTS idx_staff_profiles_clinic_exp
  ON staff_profiles (clinic_id, cert_expiration_date);

CREATE TABLE IF NOT EXISTS staff_documents (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  doc_type TEXT NOT NULL DEFAULT 'rbt_certification',
  title TEXT NOT NULL DEFAULT '',
  file_name TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  file_data_url TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending_verification',
  issue_date TEXT NOT NULL DEFAULT '',
  expiration_date TEXT NOT NULL DEFAULT '',
  uploaded_by TEXT NOT NULL DEFAULT '',
  uploaded_at TEXT NOT NULL DEFAULT '',
  reviewer_name TEXT NOT NULL DEFAULT '',
  reviewed_at TEXT NOT NULL DEFAULT '',
  review_note TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_staff_documents_clinic_user
  ON staff_documents (clinic_id, user_id, doc_type, version DESC);
