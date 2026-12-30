-- 005_rcm_billing_core.sql
-- RBT Sepia Multi-Payer ABA Billing & Revenue Cycle Management (RCM 1.0 - Milestone 1)
-- Tenant-isolated (clinic_id), idempotent financial ledger, versioned payer rules,
-- transactional authorization unit ledger, X12 837P / 999 / 277CA / 835 / 270-271 traceability.

CREATE TABLE IF NOT EXISTS rcm_payers (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  name TEXT NOT NULL,
  payer_type TEXT NOT NULL DEFAULT 'commercial',
  state_code TEXT NOT NULL DEFAULT 'CA',
  timely_filing_days INTEGER NOT NULL DEFAULT 180,
  clearinghouse_routing_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  notes TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_payers_clinic ON rcm_payers (clinic_id, status);

CREATE TABLE IF NOT EXISTS rcm_payer_plans (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  product TEXT NOT NULL DEFAULT 'PPO',
  network_type TEXT NOT NULL DEFAULT 'in_network',
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  requirements_json TEXT NOT NULL DEFAULT '{}',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_payer_plans_clinic_payer ON rcm_payer_plans (clinic_id, payer_id);

CREATE TABLE IF NOT EXISTS rcm_payer_contracts (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  plan_id BIGINT REFERENCES rcm_payer_plans(id) ON DELETE SET NULL,
  contract_reference TEXT NOT NULL DEFAULT '',
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  timely_filing_days INTEGER NOT NULL DEFAULT 180,
  billing_npi TEXT NOT NULL DEFAULT '',
  tax_id_ref TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_payer_contracts_clinic ON rcm_payer_contracts (clinic_id, payer_id, status);

CREATE TABLE IF NOT EXISTS rcm_fee_schedules (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  contract_id BIGINT NOT NULL REFERENCES rcm_payer_contracts(id) ON DELETE CASCADE,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  plan_id BIGINT,
  cpt_code TEXT NOT NULL,
  modifier TEXT NOT NULL DEFAULT '',
  provider_type TEXT NOT NULL DEFAULT 'RBT',
  place_of_service TEXT NOT NULL DEFAULT '11',
  rate NUMERIC(12, 2) NOT NULL DEFAULT 0,
  unit_type TEXT NOT NULL DEFAULT '15_min',
  unit_rule TEXT NOT NULL DEFAULT 'cms_8_min',
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_fee_schedules_lookup
  ON rcm_fee_schedules (clinic_id, contract_id, cpt_code, status);

CREATE TABLE IF NOT EXISTS rcm_payer_rules (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  plan_id BIGINT,
  contract_id BIGINT,
  category TEXT NOT NULL,
  service_code TEXT NOT NULL DEFAULT '*',
  conditions_json TEXT NOT NULL DEFAULT '{}',
  action TEXT NOT NULL DEFAULT 'validate',
  severity TEXT NOT NULL DEFAULT 'blocking',
  hard_restriction INTEGER NOT NULL DEFAULT 1,
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'draft',
  source_reference TEXT NOT NULL DEFAULT '',
  test_evidence TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  approved_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_payer_rules_eval
  ON rcm_payer_rules (clinic_id, payer_id, status, effective_from);

CREATE TABLE IF NOT EXISTS rcm_patient_insurance (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  plan_id BIGINT,
  encrypted_member_id TEXT NOT NULL DEFAULT '',
  member_id_last4 TEXT NOT NULL DEFAULT '',
  group_number TEXT NOT NULL DEFAULT '',
  subscriber_name TEXT NOT NULL DEFAULT '',
  subscriber_dob TEXT NOT NULL DEFAULT '',
  subscriber_relation TEXT NOT NULL DEFAULT 'child',
  cob_order INTEGER NOT NULL DEFAULT 1,
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  verification_status TEXT NOT NULL DEFAULT 'unverified',
  aba_benefit_verified INTEGER NOT NULL DEFAULT 0,
  last_verified_at TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_patient_ins_clinic_client
  ON rcm_patient_insurance (clinic_id, client_id, cob_order, status);

CREATE TABLE IF NOT EXISTS rcm_eligibility_checks (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  patient_insurance_id BIGINT REFERENCES rcm_patient_insurance(id) ON DELETE SET NULL,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  adapter TEXT NOT NULL DEFAULT 'office_ally_sandbox',
  service_date TEXT NOT NULL DEFAULT '',
  coverage_status TEXT NOT NULL DEFAULT 'unknown',
  aba_benefit_detected INTEGER NOT NULL DEFAULT 0,
  copay_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  deductible_remaining NUMERIC(12, 2) NOT NULL DEFAULT 0,
  coinsurance_pct INTEGER NOT NULL DEFAULT 0,
  warnings_json TEXT NOT NULL DEFAULT '[]',
  request_270_raw TEXT NOT NULL DEFAULT '',
  response_271_raw TEXT NOT NULL DEFAULT '',
  normalized_json TEXT NOT NULL DEFAULT '{}',
  checked_by TEXT NOT NULL DEFAULT '',
  checked_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_elig_clinic_client ON rcm_eligibility_checks (clinic_id, client_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS rcm_authorizations (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE CASCADE,
  plan_id BIGINT,
  auth_number TEXT NOT NULL,
  effective_from TEXT NOT NULL DEFAULT '',
  effective_to TEXT NOT NULL DEFAULT '',
  diagnosis_code TEXT NOT NULL DEFAULT 'F84.0',
  status TEXT NOT NULL DEFAULT 'active',
  source_document TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_auths_clinic_client ON rcm_authorizations (clinic_id, client_id, status);

CREATE TABLE IF NOT EXISTS rcm_authorization_lines (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  authorization_id BIGINT NOT NULL REFERENCES rcm_authorizations(id) ON DELETE CASCADE,
  cpt_code TEXT NOT NULL,
  modifier TEXT NOT NULL DEFAULT '',
  approved_units NUMERIC(10, 2) NOT NULL DEFAULT 0,
  unit_type TEXT NOT NULL DEFAULT '15_min',
  provider_restriction TEXT NOT NULL DEFAULT '',
  location_restriction TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'active'
);
CREATE INDEX IF NOT EXISTS idx_rcm_auth_lines_auth ON rcm_authorization_lines (clinic_id, authorization_id, cpt_code);

CREATE TABLE IF NOT EXISTS rcm_authorization_ledger (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  authorization_id BIGINT NOT NULL REFERENCES rcm_authorizations(id) ON DELETE CASCADE,
  authorization_line_id BIGINT NOT NULL REFERENCES rcm_authorization_lines(id) ON DELETE CASCADE,
  billing_line_id BIGINT,
  claim_id BIGINT,
  event_type TEXT NOT NULL,
  units NUMERIC(10, 2) NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '',
  actor_name TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_auth_ledger_line ON rcm_authorization_ledger (clinic_id, authorization_line_id, created_at);

CREATE TABLE IF NOT EXISTS rcm_billing_lines (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  session_id BIGINT,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  rendering_provider_id BIGINT,
  supervising_provider_id BIGINT,
  payer_id BIGINT,
  plan_id BIGINT,
  contract_id BIGINT,
  patient_insurance_id BIGINT,
  authorization_id BIGINT,
  authorization_line_id BIGINT,
  service_date TEXT NOT NULL DEFAULT '',
  start_time TEXT NOT NULL DEFAULT '',
  end_time TEXT NOT NULL DEFAULT '',
  duration_minutes INTEGER NOT NULL DEFAULT 0,
  cpt_code TEXT NOT NULL DEFAULT '97153',
  modifiers_json TEXT NOT NULL DEFAULT '[]',
  diagnosis_code TEXT NOT NULL DEFAULT 'F84.0',
  place_of_service TEXT NOT NULL DEFAULT '11',
  calculated_units NUMERIC(10, 2) NOT NULL DEFAULT 0,
  unit_type TEXT NOT NULL DEFAULT '15_min',
  unit_rule_applied TEXT NOT NULL DEFAULT 'cms_8_min',
  contracted_rate NUMERIC(12, 2) NOT NULL DEFAULT 0,
  charge_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  fee_schedule_id BIGINT,
  fee_schedule_snapshot_json TEXT NOT NULL DEFAULT '{}',
  rule_version_snapshot_json TEXT NOT NULL DEFAULT '[]',
  validation_status TEXT NOT NULL DEFAULT 'pending',
  claim_eligible INTEGER NOT NULL DEFAULT 0,
  claim_id BIGINT,
  source_mode TEXT NOT NULL DEFAULT 'integrated_session',
  status TEXT NOT NULL DEFAULT 'ready',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_bill_lines_clinic ON rcm_billing_lines (clinic_id, client_id, service_date);

CREATE TABLE IF NOT EXISTS rcm_billing_holds (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  billing_line_id BIGINT REFERENCES rcm_billing_lines(id) ON DELETE CASCADE,
  claim_id BIGINT,
  category TEXT NOT NULL DEFAULT 'validation',
  reason_code TEXT NOT NULL DEFAULT '',
  message TEXT NOT NULL DEFAULT '',
  severity TEXT NOT NULL DEFAULT 'blocking',
  hard_restriction INTEGER NOT NULL DEFAULT 1,
  assigned_user_id BIGINT,
  assigned_user_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  resolution_note TEXT NOT NULL DEFAULT '',
  resolved_by TEXT NOT NULL DEFAULT '',
  resolved_at TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_holds_clinic_status ON rcm_billing_holds (clinic_id, status, severity);

CREATE TABLE IF NOT EXISTS rcm_claims (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  payer_id BIGINT NOT NULL REFERENCES rcm_payers(id) ON DELETE RESTRICT,
  plan_id BIGINT,
  contract_id BIGINT,
  patient_insurance_id BIGINT,
  claim_type TEXT NOT NULL DEFAULT '837P',
  frequency_code TEXT NOT NULL DEFAULT '1',
  control_number TEXT NOT NULL UNIQUE,
  original_claim_id BIGINT,
  original_control_number TEXT NOT NULL DEFAULT '',
  payer_claim_control_number TEXT NOT NULL DEFAULT '',
  service_from TEXT NOT NULL DEFAULT '',
  service_to TEXT NOT NULL DEFAULT '',
  total_charge NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_expected NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_allowed NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_paid NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_contractual_adj NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_other_adj NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_patient_resp NUMERIC(12, 2) NOT NULL DEFAULT 0,
  balance_due NUMERIC(12, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'ready',
  clearinghouse_adapter TEXT NOT NULL DEFAULT 'office_ally_sandbox',
  edi_payload TEXT NOT NULL DEFAULT '',
  approved_by TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_claims_clinic_status ON rcm_claims (clinic_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS rcm_claim_lines (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  claim_id BIGINT NOT NULL REFERENCES rcm_claims(id) ON DELETE CASCADE,
  billing_line_id BIGINT REFERENCES rcm_billing_lines(id) ON DELETE SET NULL,
  line_number INTEGER NOT NULL DEFAULT 1,
  service_date TEXT NOT NULL DEFAULT '',
  cpt_code TEXT NOT NULL DEFAULT '97153',
  modifiers_json TEXT NOT NULL DEFAULT '[]',
  diagnosis_pointer TEXT NOT NULL DEFAULT '1',
  diagnosis_code TEXT NOT NULL DEFAULT 'F84.0',
  place_of_service TEXT NOT NULL DEFAULT '11',
  rendering_provider_id BIGINT,
  authorization_id BIGINT,
  authorization_line_id BIGINT,
  units NUMERIC(10, 2) NOT NULL DEFAULT 0,
  unit_type TEXT NOT NULL DEFAULT '15_min',
  charge_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  expected_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  allowed_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  contractual_adjustment NUMERIC(12, 2) NOT NULL DEFAULT 0,
  other_adjustment NUMERIC(12, 2) NOT NULL DEFAULT 0,
  patient_responsibility NUMERIC(12, 2) NOT NULL DEFAULT 0,
  fee_schedule_id BIGINT,
  fee_schedule_snapshot_json TEXT NOT NULL DEFAULT '{}',
  rule_version_snapshot_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'ready'
);
CREATE INDEX IF NOT EXISTS idx_rcm_claim_lines_claim ON rcm_claim_lines (clinic_id, claim_id, line_number);

CREATE TABLE IF NOT EXISTS rcm_claim_submissions (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  claim_id BIGINT NOT NULL REFERENCES rcm_claims(id) ON DELETE CASCADE,
  adapter TEXT NOT NULL DEFAULT 'office_ally_sandbox',
  submission_mode TEXT NOT NULL DEFAULT 'sandbox',
  attempt_number INTEGER NOT NULL DEFAULT 1,
  idempotency_key TEXT NOT NULL,
  external_reference TEXT NOT NULL DEFAULT '',
  clearinghouse_payer_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'submitted',
  request_payload TEXT NOT NULL DEFAULT '',
  response_payload_json TEXT NOT NULL DEFAULT '{}',
  approval_reference TEXT NOT NULL DEFAULT '',
  submitted_by TEXT NOT NULL DEFAULT '',
  submitted_at TEXT NOT NULL DEFAULT '',
  UNIQUE (clinic_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_rcm_submissions_claim ON rcm_claim_submissions (clinic_id, claim_id, attempt_number DESC);

CREATE TABLE IF NOT EXISTS rcm_claim_acknowledgments (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  claim_id BIGINT NOT NULL REFERENCES rcm_claims(id) ON DELETE CASCADE,
  submission_id BIGINT REFERENCES rcm_claim_submissions(id) ON DELETE CASCADE,
  transaction_type TEXT NOT NULL DEFAULT '999',
  external_status TEXT NOT NULL DEFAULT '',
  reason_codes_json TEXT NOT NULL DEFAULT '[]',
  raw_payload TEXT NOT NULL DEFAULT '',
  parsed_json TEXT NOT NULL DEFAULT '{}',
  received_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_acks_claim ON rcm_claim_acknowledgments (clinic_id, claim_id, received_at DESC);

CREATE TABLE IF NOT EXISTS rcm_era_imports (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  payer_id BIGINT,
  clearinghouse_connection_id TEXT NOT NULL DEFAULT 'office_ally_sandbox',
  source TEXT NOT NULL DEFAULT 'X12_835',
  file_hash TEXT NOT NULL,
  trace_number TEXT NOT NULL DEFAULT '',
  eft_reference TEXT NOT NULL DEFAULT '',
  check_date TEXT NOT NULL DEFAULT '',
  total_paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  detected_claims_count INTEGER NOT NULL DEFAULT 0,
  matched_claims_count INTEGER NOT NULL DEFAULT 0,
  unmatched_claims_count INTEGER NOT NULL DEFAULT 0,
  unmatched_exceptions_json TEXT NOT NULL DEFAULT '[]',
  raw_payload TEXT NOT NULL DEFAULT '',
  processing_status TEXT NOT NULL DEFAULT 'processed',
  imported_by TEXT NOT NULL DEFAULT '',
  imported_at TEXT NOT NULL DEFAULT '',
  UNIQUE (clinic_id, file_hash)
);
CREATE INDEX IF NOT EXISTS idx_rcm_era_clinic ON rcm_era_imports (clinic_id, imported_at DESC);

CREATE TABLE IF NOT EXISTS rcm_payments (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  era_import_id BIGINT REFERENCES rcm_era_imports(id) ON DELETE SET NULL,
  payer_id BIGINT,
  eft_reference TEXT NOT NULL DEFAULT '',
  payment_date TEXT NOT NULL DEFAULT '',
  amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'posted',
  idempotency_key TEXT NOT NULL DEFAULT '',
  is_reversal INTEGER NOT NULL DEFAULT 0,
  reversed_payment_id BIGINT,
  posted_by TEXT NOT NULL DEFAULT '',
  posted_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_payments_clinic ON rcm_payments (clinic_id, posted_at DESC);

CREATE TABLE IF NOT EXISTS rcm_payment_allocations (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  payment_id BIGINT NOT NULL REFERENCES rcm_payments(id) ON DELETE CASCADE,
  claim_id BIGINT NOT NULL REFERENCES rcm_claims(id) ON DELETE CASCADE,
  claim_line_id BIGINT REFERENCES rcm_claim_lines(id) ON DELETE SET NULL,
  expected_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  allowed_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  paid_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  contractual_adjustment NUMERIC(12, 2) NOT NULL DEFAULT 0,
  other_adjustment NUMERIC(12, 2) NOT NULL DEFAULT 0,
  patient_responsibility NUMERIC(12, 2) NOT NULL DEFAULT 0,
  variance_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  carc_codes_json TEXT NOT NULL DEFAULT '[]',
  rarc_codes_json TEXT NOT NULL DEFAULT '[]',
  is_reversal INTEGER NOT NULL DEFAULT 0,
  reversed_allocation_id BIGINT,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_alloc_claim ON rcm_payment_allocations (clinic_id, claim_id, created_at DESC);

CREATE TABLE IF NOT EXISTS rcm_denials (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  claim_id BIGINT NOT NULL REFERENCES rcm_claims(id) ON DELETE CASCADE,
  claim_line_id BIGINT REFERENCES rcm_claim_lines(id) ON DELETE SET NULL,
  era_import_id BIGINT REFERENCES rcm_era_imports(id) ON DELETE SET NULL,
  carc_code TEXT NOT NULL DEFAULT '',
  rarc_code TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'coding',
  description TEXT NOT NULL DEFAULT '',
  denied_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  appeal_deadline TEXT NOT NULL DEFAULT '',
  assigned_user_id BIGINT,
  assigned_user_name TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'open',
  action_history_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_denials_clinic_status ON rcm_denials (clinic_id, status, appeal_deadline);

CREATE TABLE IF NOT EXISTS rcm_domain_events (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  event_name TEXT NOT NULL,
  schema_version TEXT NOT NULL DEFAULT '1.0',
  resource_type TEXT NOT NULL DEFAULT '',
  resource_id TEXT NOT NULL DEFAULT '',
  payload_json TEXT NOT NULL DEFAULT '{}',
  signature_hmac TEXT NOT NULL DEFAULT '',
  delivery_status TEXT NOT NULL DEFAULT 'recorded',
  retry_count INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_events_clinic ON rcm_domain_events (clinic_id, created_at DESC);
