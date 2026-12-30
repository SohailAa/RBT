// Shared RCM 1.0 Database Schema, Defaults, CPT Reference Catalog & Field Encryption Helpers
// Compatible across SQLite (node:sqlite), PostgreSQL (pg), and MemoryDB.

const crypto = require('crypto');

const ALL_RCM_TABLES = [
  'rcm_payers',
  'rcm_payer_plans',
  'rcm_payer_contracts',
  'rcm_fee_schedules',
  'rcm_payer_rules',
  'rcm_patient_insurance',
  'rcm_eligibility_checks',
  'rcm_authorizations',
  'rcm_authorization_lines',
  'rcm_authorization_ledger',
  'rcm_billing_lines',
  'rcm_billing_holds',
  'rcm_claims',
  'rcm_claim_lines',
  'rcm_claim_submissions',
  'rcm_claim_acknowledgments',
  'rcm_era_imports',
  'rcm_payments',
  'rcm_payment_allocations',
  'rcm_denials',
  'rcm_domain_events',
  'rcm_client_billing_profiles',
  'rcm_private_invoices',
  'rcm_private_invoice_lines',
  'rcm_private_invoice_payments'
];

const RCM_CLIENT_SCOPED_TABLES = [
  'rcm_patient_insurance',
  'rcm_eligibility_checks',
  'rcm_authorizations',
  'rcm_billing_lines',
  'rcm_claims',
  'rcm_client_billing_profiles',
  'rcm_private_invoices'
];

// Standard ABA CPT & Modifier Reference Catalog (RCM-007)
const ABA_CPT_CATALOG = [
  {
    code: '97151',
    name: 'Behavior Identification Assessment',
    default_unit_type: '15_min',
    provider_types: ['BCBA', 'BCaBA'],
    description: 'Assessment administered by a physician or QHP (BCBA), each 15 minutes.'
  },
  {
    code: '97152',
    name: 'Behavior Identification Supporting Assessment',
    default_unit_type: '15_min',
    provider_types: ['RBT', 'BCaBA'],
    description: 'Supporting assessment administered by technician under QHP direction, each 15 minutes.'
  },
  {
    code: '97153',
    name: 'Adaptive Behavior Treatment by Protocol',
    default_unit_type: '15_min',
    provider_types: ['RBT', 'BCaBA', 'BCBA'],
    description: 'Direct 1:1 ABA therapy by protocol administered by technician, each 15 minutes.'
  },
  {
    code: '97154',
    name: 'Group Adaptive Behavior Treatment by Protocol',
    default_unit_type: '15_min',
    provider_types: ['RBT', 'BCaBA'],
    description: 'Group ABA therapy by protocol (2+ patients), each 15 minutes.'
  },
  {
    code: '97155',
    name: 'Adaptive Behavior Treatment with Protocol Modification',
    default_unit_type: '15_min',
    provider_types: ['BCBA', 'BCaBA'],
    description: 'Direct protocol modification / supervision administered by QHP (BCBA), each 15 minutes.'
  },
  {
    code: '97156',
    name: 'Family Adaptive Behavior Treatment Guidance',
    default_unit_type: '15_min',
    provider_types: ['BCBA', 'BCaBA'],
    description: 'Caregiver / family ABA guidance administered by QHP, each 15 minutes.'
  },
  {
    code: '97158',
    name: 'Group Adaptive Behavior Treatment with Protocol Modification',
    default_unit_type: '15_min',
    provider_types: ['BCBA'],
    description: 'Group protocol modification administered by QHP, each 15 minutes.'
  }
];

const ABA_MODIFIER_CATALOG = [
  { code: 'HO', name: 'Master\'s Degree Level (BCBA / QHP)', typical_roles: ['BCBA'] },
  { code: 'HN', name: 'Bachelor\'s Degree Level (BCaBA / Mid-Tier)', typical_roles: ['BCaBA', 'RBT'] },
  { code: 'HM', name: 'Less than Bachelor\'s Degree Level (RBT / BT)', typical_roles: ['RBT'] },
  { code: '95', name: 'Synchronous Telemedicine Service', typical_roles: ['BCBA', 'BCaBA', 'RBT'] },
  { code: 'GT', name: 'Interactive Audio & Video Telehealth (Payer Specific)', typical_roles: ['BCBA', 'BCaBA'] },
  { code: 'XP', name: 'Separate Practitioner (Concurrent Session)', typical_roles: ['BCBA', 'RBT'] },
  { code: '59', name: 'Distinct Procedural Service', typical_roles: ['BCBA', 'RBT'] }
];

const CMS_POS_CATALOG = [
  { code: '11', label: 'Office / Clinic', setting: 'Clinic' },
  { code: '12', label: 'Home', setting: 'Home' },
  { code: '03', label: 'School', setting: 'School' },
  { code: '02', label: 'Telehealth (Other than Patient Home)', setting: 'Telehealth' },
  { code: '10', label: 'Telehealth Provided in Patient\'s Home', setting: 'Telehealth' },
  { code: '99', label: 'Other / Community Setting', setting: 'Community' }
];

const SETTING_TO_POS = {
  clinic: '11',
  office: '11',
  home: '12',
  school: '03',
  telehealth: '10',
  community: '99'
};

const CARC_CATALOG = {
  '4': { category: 'coding', desc: 'Procedure code inconsistent with modifier used or missing required modifier.' },
  '16': { category: 'documentation', desc: 'Claim/service lacks information or has submission/billing error.' },
  '18': { category: 'duplicate', desc: 'Exact duplicate claim/service.' },
  '27': { category: 'coverage', desc: 'Expenses incurred after coverage terminated.' },
  '29': { category: 'timely_filing', desc: 'The time limit for filing has expired.' },
  '45': { category: 'contractual', desc: 'Charge exceeds fee schedule/maximum allowable or contracted legislated fee arrangement.' },
  '50': { category: 'medical_necessity', desc: 'Non-covered service because not deemed medically necessary by payer.' },
  '96': { category: 'non_covered', desc: 'Non-covered charge(s).' },
  '97': { category: 'bundling', desc: 'Benefit for this service is included in payment/allowance for another service.' },
  '109': { category: 'payer_routing', desc: 'Claim/service not covered by this payer/contractor. Must send to correct payer.' },
  '197': { category: 'authorization', desc: 'Precertification/authorization/notification/pre-treatment absent.' },
  '198': { category: 'authorization', desc: 'Precertification/notification/authorization/pre-treatment exceeded.' },
  'B7': { category: 'provider_enrollment', desc: 'This provider was not certified/eligible to be paid for this procedure/service on this date of service.' },
  '1': { category: 'patient_responsibility', desc: 'Deductible amount.' },
  '2': { category: 'patient_responsibility', desc: 'Coinsurance amount.' },
  '3': { category: 'patient_responsibility', desc: 'Co-payment amount.' }
};

const RCM_SQLITE_DDL = `
CREATE TABLE IF NOT EXISTS rcm_payers(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, name TEXT, payer_type TEXT DEFAULT 'commercial', state_code TEXT DEFAULT 'CA', timely_filing_days INTEGER DEFAULT 180, clearinghouse_routing_json TEXT DEFAULT '{}', status TEXT DEFAULT 'active', notes TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_payer_plans(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, payer_id INTEGER, name TEXT, product TEXT DEFAULT 'PPO', network_type TEXT DEFAULT 'in_network', effective_from TEXT DEFAULT '', effective_to TEXT DEFAULT '', requirements_json TEXT DEFAULT '{}', status TEXT DEFAULT 'active', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_payer_contracts(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, payer_id INTEGER, plan_id INTEGER, contract_reference TEXT DEFAULT '', effective_from TEXT DEFAULT '', effective_to TEXT DEFAULT '', timely_filing_days INTEGER DEFAULT 180, billing_npi TEXT DEFAULT '', tax_id_ref TEXT DEFAULT '', status TEXT DEFAULT 'active', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_fee_schedules(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, contract_id INTEGER, payer_id INTEGER, plan_id INTEGER, cpt_code TEXT, modifier TEXT DEFAULT '', provider_type TEXT DEFAULT 'RBT', place_of_service TEXT DEFAULT '11', rate REAL DEFAULT 0, unit_type TEXT DEFAULT '15_min', unit_rule TEXT DEFAULT 'cms_8_min', effective_from TEXT DEFAULT '', effective_to TEXT DEFAULT '', status TEXT DEFAULT 'active', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_payer_rules(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, payer_id INTEGER, plan_id INTEGER, contract_id INTEGER, category TEXT, service_code TEXT DEFAULT '*', conditions_json TEXT DEFAULT '{}', action TEXT DEFAULT 'validate', severity TEXT DEFAULT 'blocking', hard_restriction INTEGER DEFAULT 1, effective_from TEXT DEFAULT '', effective_to TEXT DEFAULT '', version INTEGER DEFAULT 1, status TEXT DEFAULT 'draft', source_reference TEXT DEFAULT '', test_evidence TEXT DEFAULT '', approved_by TEXT DEFAULT '', approved_at TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_patient_insurance(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, client_id INTEGER, payer_id INTEGER, plan_id INTEGER, encrypted_member_id TEXT DEFAULT '', member_id_last4 TEXT DEFAULT '', group_number TEXT DEFAULT '', subscriber_name TEXT DEFAULT '', subscriber_dob TEXT DEFAULT '', subscriber_relation TEXT DEFAULT 'child', cob_order INTEGER DEFAULT 1, effective_from TEXT DEFAULT '', effective_to TEXT DEFAULT '', verification_status TEXT DEFAULT 'unverified', aba_benefit_verified INTEGER DEFAULT 0, last_verified_at TEXT DEFAULT '', status TEXT DEFAULT 'active', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_eligibility_checks(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, client_id INTEGER, patient_insurance_id INTEGER, payer_id INTEGER, adapter TEXT DEFAULT 'office_ally_sandbox', service_date TEXT DEFAULT '', coverage_status TEXT DEFAULT 'unknown', aba_benefit_detected INTEGER DEFAULT 0, copay_amount REAL DEFAULT 0, deductible_remaining REAL DEFAULT 0, coinsurance_pct INTEGER DEFAULT 0, warnings_json TEXT DEFAULT '[]', request_270_raw TEXT DEFAULT '', response_271_raw TEXT DEFAULT '', normalized_json TEXT DEFAULT '{}', checked_by TEXT DEFAULT '', checked_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_authorizations(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, client_id INTEGER, payer_id INTEGER, plan_id INTEGER, auth_number TEXT, effective_from TEXT DEFAULT '', effective_to TEXT DEFAULT '', diagnosis_code TEXT DEFAULT 'F84.0', status TEXT DEFAULT 'active', source_document TEXT DEFAULT '', notes TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_authorization_lines(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, authorization_id INTEGER, cpt_code TEXT, modifier TEXT DEFAULT '', approved_units REAL DEFAULT 0, unit_type TEXT DEFAULT '15_min', provider_restriction TEXT DEFAULT '', location_restriction TEXT DEFAULT '', status TEXT DEFAULT 'active');
CREATE TABLE IF NOT EXISTS rcm_authorization_ledger(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, authorization_id INTEGER, authorization_line_id INTEGER, billing_line_id INTEGER, claim_id INTEGER, event_type TEXT, units REAL DEFAULT 0, reason TEXT DEFAULT '', actor_name TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_billing_lines(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, session_id INTEGER, appointment_id INTEGER, client_id INTEGER, rendering_provider_id INTEGER, supervising_provider_id INTEGER, payer_id INTEGER, plan_id INTEGER, contract_id INTEGER, patient_insurance_id INTEGER, authorization_id INTEGER, authorization_line_id INTEGER, billing_type TEXT DEFAULT 'insurance', review_status TEXT DEFAULT 'draft', invoice_id INTEGER, override_reason TEXT DEFAULT '', override_by TEXT DEFAULT '', override_at TEXT DEFAULT '', service_date TEXT DEFAULT '', start_time TEXT DEFAULT '', end_time TEXT DEFAULT '', duration_minutes INTEGER DEFAULT 0, cpt_code TEXT DEFAULT '97153', modifiers_json TEXT DEFAULT '[]', diagnosis_code TEXT DEFAULT 'F84.0', place_of_service TEXT DEFAULT '11', calculated_units REAL DEFAULT 0, unit_type TEXT DEFAULT '15_min', unit_rule_applied TEXT DEFAULT 'cms_8_min', contracted_rate REAL DEFAULT 0, charge_amount REAL DEFAULT 0, fee_schedule_id INTEGER, fee_schedule_snapshot_json TEXT DEFAULT '{}', rule_version_snapshot_json TEXT DEFAULT '[]', validation_status TEXT DEFAULT 'pending', claim_eligible INTEGER DEFAULT 0, claim_id INTEGER, source_mode TEXT DEFAULT 'integrated_session', status TEXT DEFAULT 'ready', created_by TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_billing_holds(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, billing_line_id INTEGER, claim_id INTEGER, category TEXT DEFAULT 'validation', reason_code TEXT DEFAULT '', message TEXT DEFAULT '', severity TEXT DEFAULT 'blocking', hard_restriction INTEGER DEFAULT 1, assigned_user_id INTEGER, assigned_user_name TEXT DEFAULT '', status TEXT DEFAULT 'open', resolution_note TEXT DEFAULT '', resolved_by TEXT DEFAULT '', resolved_at TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_claims(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, client_id INTEGER, payer_id INTEGER, plan_id INTEGER, contract_id INTEGER, patient_insurance_id INTEGER, claim_type TEXT DEFAULT '837P', frequency_code TEXT DEFAULT '1', control_number TEXT UNIQUE, original_claim_id INTEGER, original_control_number TEXT DEFAULT '', payer_claim_control_number TEXT DEFAULT '', service_from TEXT DEFAULT '', service_to TEXT DEFAULT '', total_charge REAL DEFAULT 0, total_expected REAL DEFAULT 0, total_allowed REAL DEFAULT 0, total_paid REAL DEFAULT 0, total_contractual_adj REAL DEFAULT 0, total_other_adj REAL DEFAULT 0, total_patient_resp REAL DEFAULT 0, balance_due REAL DEFAULT 0, status TEXT DEFAULT 'ready', clearinghouse_adapter TEXT DEFAULT 'office_ally_sandbox', edi_payload TEXT DEFAULT '', approved_by TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_claim_lines(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, claim_id INTEGER, billing_line_id INTEGER, line_number INTEGER DEFAULT 1, service_date TEXT DEFAULT '', cpt_code TEXT DEFAULT '97153', modifiers_json TEXT DEFAULT '[]', diagnosis_pointer TEXT DEFAULT '1', diagnosis_code TEXT DEFAULT 'F84.0', place_of_service TEXT DEFAULT '11', rendering_provider_id INTEGER, authorization_id INTEGER, authorization_line_id INTEGER, units REAL DEFAULT 0, unit_type TEXT DEFAULT '15_min', charge_amount REAL DEFAULT 0, expected_amount REAL DEFAULT 0, allowed_amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, contractual_adjustment REAL DEFAULT 0, other_adjustment REAL DEFAULT 0, patient_responsibility REAL DEFAULT 0, fee_schedule_id INTEGER, fee_schedule_snapshot_json TEXT DEFAULT '{}', rule_version_snapshot_json TEXT DEFAULT '[]', status TEXT DEFAULT 'ready');
CREATE TABLE IF NOT EXISTS rcm_claim_submissions(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, claim_id INTEGER, adapter TEXT DEFAULT 'office_ally_sandbox', submission_mode TEXT DEFAULT 'sandbox', attempt_number INTEGER DEFAULT 1, idempotency_key TEXT, external_reference TEXT DEFAULT '', clearinghouse_payer_id TEXT DEFAULT '', status TEXT DEFAULT 'submitted', request_payload TEXT DEFAULT '', response_payload_json TEXT DEFAULT '{}', approval_reference TEXT DEFAULT '', submitted_by TEXT DEFAULT '', submitted_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_claim_acknowledgments(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, claim_id INTEGER, submission_id INTEGER, transaction_type TEXT DEFAULT '999', external_status TEXT DEFAULT '', reason_codes_json TEXT DEFAULT '[]', raw_payload TEXT DEFAULT '', parsed_json TEXT DEFAULT '{}', received_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_era_imports(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, payer_id INTEGER, clearinghouse_connection_id TEXT DEFAULT 'office_ally_sandbox', source TEXT DEFAULT 'X12_835', file_hash TEXT, trace_number TEXT DEFAULT '', eft_reference TEXT DEFAULT '', check_date TEXT DEFAULT '', total_paid_amount REAL DEFAULT 0, detected_claims_count INTEGER DEFAULT 0, matched_claims_count INTEGER DEFAULT 0, unmatched_claims_count INTEGER DEFAULT 0, unmatched_exceptions_json TEXT DEFAULT '[]', raw_payload TEXT DEFAULT '', processing_status TEXT DEFAULT 'processed', imported_by TEXT DEFAULT '', imported_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_payments(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, era_import_id INTEGER, payer_id INTEGER, eft_reference TEXT DEFAULT '', payment_date TEXT DEFAULT '', amount REAL DEFAULT 0, status TEXT DEFAULT 'posted', idempotency_key TEXT DEFAULT '', is_reversal INTEGER DEFAULT 0, reversed_payment_id INTEGER, posted_by TEXT DEFAULT '', posted_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_payment_allocations(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, payment_id INTEGER, claim_id INTEGER, claim_line_id INTEGER, expected_amount REAL DEFAULT 0, allowed_amount REAL DEFAULT 0, paid_amount REAL DEFAULT 0, contractual_adjustment REAL DEFAULT 0, other_adjustment REAL DEFAULT 0, patient_responsibility REAL DEFAULT 0, variance_amount REAL DEFAULT 0, carc_codes_json TEXT DEFAULT '[]', rarc_codes_json TEXT DEFAULT '[]', is_reversal INTEGER DEFAULT 0, reversed_allocation_id INTEGER, created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_denials(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, claim_id INTEGER, claim_line_id INTEGER, era_import_id INTEGER, carc_code TEXT DEFAULT '', rarc_code TEXT DEFAULT '', category TEXT DEFAULT 'coding', description TEXT DEFAULT '', denied_amount REAL DEFAULT 0, appeal_deadline TEXT DEFAULT '', assigned_user_id INTEGER, assigned_user_name TEXT DEFAULT '', status TEXT DEFAULT 'open', action_history_json TEXT DEFAULT '[]', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_domain_events(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, event_name TEXT, schema_version TEXT DEFAULT '1.0', resource_type TEXT DEFAULT '', resource_id TEXT DEFAULT '', payload_json TEXT DEFAULT '{}', signature_hmac TEXT DEFAULT '', delivery_status TEXT DEFAULT 'recorded', retry_count INTEGER DEFAULT 0, created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_client_billing_profiles(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, client_id INTEGER, billing_responsibility TEXT DEFAULT 'insurance', billing_address TEXT DEFAULT '', invoice_recipient_name TEXT DEFAULT '', invoice_email TEXT DEFAULT '', invoice_frequency TEXT DEFAULT 'monthly', payment_terms_days INTEGER DEFAULT 15, private_pay_rate REAL DEFAULT 22, private_pay_cpt_rates_json TEXT DEFAULT '{"97151":42,"97153":22,"97155":38,"97156":35}', notes TEXT DEFAULT '', updated_by TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_private_invoices(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, client_id INTEGER, invoice_number TEXT UNIQUE, issue_date TEXT DEFAULT '', due_date TEXT DEFAULT '', subtotal REAL DEFAULT 0, adjustments_total REAL DEFAULT 0, total_amount REAL DEFAULT 0, amount_paid REAL DEFAULT 0, balance_due REAL DEFAULT 0, status TEXT DEFAULT 'draft', recipient_name TEXT DEFAULT '', billing_address TEXT DEFAULT '', invoice_email TEXT DEFAULT '', notes TEXT DEFAULT '', sent_at TEXT DEFAULT '', voided_at TEXT DEFAULT '', void_reason TEXT DEFAULT '', history_json TEXT DEFAULT '[]', created_by TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS rcm_private_invoice_lines(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, invoice_id INTEGER, billing_line_id INTEGER, session_id INTEGER, service_date TEXT DEFAULT '', cpt_code TEXT DEFAULT '97153', description TEXT DEFAULT '', units REAL DEFAULT 0, rate REAL DEFAULT 0, adjustment REAL DEFAULT 0, line_total REAL DEFAULT 0);
CREATE TABLE IF NOT EXISTS rcm_private_invoice_payments(id INTEGER PRIMARY KEY, uuid TEXT UNIQUE, clinic_id INTEGER DEFAULT 1, invoice_id INTEGER, payment_date TEXT DEFAULT '', amount REAL DEFAULT 0, method TEXT DEFAULT 'card', reference TEXT DEFAULT '', note TEXT DEFAULT '', is_reversal INTEGER DEFAULT 0, reversed_payment_id INTEGER, recorded_by TEXT DEFAULT '', recorded_at TEXT DEFAULT '');
`;

const RCM_MEMORY_DEFAULTS = {
  rcm_payers: { clinic_id: 1, payer_type: 'commercial', state_code: 'CA', timely_filing_days: 180, clearinghouse_routing_json: '{}', status: 'active', notes: '', created_at: '', updated_at: '' },
  rcm_payer_plans: { clinic_id: 1, product: 'PPO', network_type: 'in_network', effective_from: '', effective_to: '', requirements_json: '{}', status: 'active', created_at: '' },
  rcm_payer_contracts: { clinic_id: 1, plan_id: null, contract_reference: '', effective_from: '', effective_to: '', timely_filing_days: 180, billing_npi: '', tax_id_ref: '', status: 'active', created_at: '' },
  rcm_fee_schedules: { clinic_id: 1, plan_id: null, modifier: '', provider_type: 'RBT', place_of_service: '11', rate: 0, unit_type: '15_min', unit_rule: 'cms_8_min', effective_from: '', effective_to: '', status: 'active', created_at: '' },
  rcm_payer_rules: { clinic_id: 1, plan_id: null, contract_id: null, service_code: '*', conditions_json: '{}', action: 'validate', severity: 'blocking', hard_restriction: 1, effective_from: '', effective_to: '', version: 1, status: 'draft', source_reference: '', test_evidence: '', approved_by: '', approved_at: '', created_at: '' },
  rcm_patient_insurance: { clinic_id: 1, plan_id: null, encrypted_member_id: '', member_id_last4: '', group_number: '', subscriber_name: '', subscriber_dob: '', subscriber_relation: 'child', cob_order: 1, effective_from: '', effective_to: '', verification_status: 'unverified', aba_benefit_verified: 0, last_verified_at: '', status: 'active', created_at: '' },
  rcm_eligibility_checks: { clinic_id: 1, patient_insurance_id: null, adapter: 'office_ally_sandbox', service_date: '', coverage_status: 'unknown', aba_benefit_detected: 0, copay_amount: 0, deductible_remaining: 0, coinsurance_pct: 0, warnings_json: '[]', request_270_raw: '', response_271_raw: '', normalized_json: '{}', checked_by: '', checked_at: '' },
  rcm_authorizations: { clinic_id: 1, plan_id: null, effective_from: '', effective_to: '', diagnosis_code: 'F84.0', status: 'active', source_document: '', notes: '', created_by: '', created_at: '' },
  rcm_authorization_lines: { clinic_id: 1, modifier: '', approved_units: 0, unit_type: '15_min', provider_restriction: '', location_restriction: '', status: 'active' },
  rcm_authorization_ledger: { clinic_id: 1, billing_line_id: null, claim_id: null, units: 0, reason: '', actor_name: '', created_at: '' },
  rcm_billing_lines: { clinic_id: 1, session_id: null, appointment_id: null, rendering_provider_id: null, supervising_provider_id: null, payer_id: null, plan_id: null, contract_id: null, patient_insurance_id: null, authorization_id: null, authorization_line_id: null, billing_type: 'insurance', review_status: 'draft', invoice_id: null, override_reason: '', override_by: '', override_at: '', service_date: '', start_time: '', end_time: '', duration_minutes: 0, cpt_code: '97153', modifiers_json: '[]', diagnosis_code: 'F84.0', place_of_service: '11', calculated_units: 0, unit_type: '15_min', unit_rule_applied: 'cms_8_min', contracted_rate: 0, charge_amount: 0, fee_schedule_id: null, fee_schedule_snapshot_json: '{}', rule_version_snapshot_json: '[]', validation_status: 'pending', claim_eligible: 0, claim_id: null, source_mode: 'integrated_session', status: 'ready', created_by: '', created_at: '', updated_at: '' },
  rcm_billing_holds: { clinic_id: 1, billing_line_id: null, claim_id: null, category: 'validation', reason_code: '', message: '', severity: 'blocking', hard_restriction: 1, assigned_user_id: null, assigned_user_name: '', status: 'open', resolution_note: '', resolved_by: '', resolved_at: '', created_at: '' },
  rcm_claims: { clinic_id: 1, plan_id: null, contract_id: null, patient_insurance_id: null, claim_type: '837P', frequency_code: '1', original_claim_id: null, original_control_number: '', payer_claim_control_number: '', service_from: '', service_to: '', total_charge: 0, total_expected: 0, total_allowed: 0, total_paid: 0, total_contractual_adj: 0, total_other_adj: 0, total_patient_resp: 0, balance_due: 0, status: 'ready', clearinghouse_adapter: 'office_ally_sandbox', edi_payload: '', approved_by: '', created_by: '', created_at: '', updated_at: '' },
  rcm_claim_lines: { clinic_id: 1, billing_line_id: null, line_number: 1, service_date: '', cpt_code: '97153', modifiers_json: '[]', diagnosis_pointer: '1', diagnosis_code: 'F84.0', place_of_service: '11', rendering_provider_id: null, authorization_id: null, authorization_line_id: null, units: 0, unit_type: '15_min', charge_amount: 0, expected_amount: 0, allowed_amount: 0, paid_amount: 0, contractual_adjustment: 0, other_adjustment: 0, patient_responsibility: 0, fee_schedule_id: null, fee_schedule_snapshot_json: '{}', rule_version_snapshot_json: '[]', status: 'ready' },
  rcm_claim_submissions: { clinic_id: 1, adapter: 'office_ally_sandbox', submission_mode: 'sandbox', attempt_number: 1, external_reference: '', clearinghouse_payer_id: '', status: 'submitted', request_payload: '', response_payload_json: '{}', approval_reference: '', submitted_by: '', submitted_at: '' },
  rcm_claim_acknowledgments: { clinic_id: 1, submission_id: null, transaction_type: '999', external_status: '', reason_codes_json: '[]', raw_payload: '', parsed_json: '{}', received_at: '' },
  rcm_era_imports: { clinic_id: 1, payer_id: null, clearinghouse_connection_id: 'office_ally_sandbox', source: 'X12_835', trace_number: '', eft_reference: '', check_date: '', total_paid_amount: 0, detected_claims_count: 0, matched_claims_count: 0, unmatched_claims_count: 0, unmatched_exceptions_json: '[]', raw_payload: '', processing_status: 'processed', imported_by: '', imported_at: '' },
  rcm_payments: { clinic_id: 1, era_import_id: null, payer_id: null, eft_reference: '', payment_date: '', amount: 0, status: 'posted', idempotency_key: '', is_reversal: 0, reversed_payment_id: null, posted_by: '', posted_at: '' },
  rcm_payment_allocations: { clinic_id: 1, claim_line_id: null, expected_amount: 0, allowed_amount: 0, paid_amount: 0, contractual_adjustment: 0, other_adjustment: 0, patient_responsibility: 0, variance_amount: 0, carc_codes_json: '[]', rarc_codes_json: '[]', is_reversal: 0, reversed_allocation_id: null, created_at: '' },
  rcm_denials: { clinic_id: 1, claim_line_id: null, era_import_id: null, carc_code: '', rarc_code: '', category: 'coding', description: '', denied_amount: 0, appeal_deadline: '', assigned_user_id: null, assigned_user_name: '', status: 'open', action_history_json: '[]', created_at: '', updated_at: '' },
  rcm_domain_events: { clinic_id: 1, schema_version: '1.0', resource_type: '', resource_id: '', payload_json: '{}', signature_hmac: '', delivery_status: 'recorded', retry_count: 0, created_at: '' },
  rcm_client_billing_profiles: { clinic_id: 1, billing_responsibility: 'insurance', billing_address: '', invoice_recipient_name: '', invoice_email: '', invoice_frequency: 'monthly', payment_terms_days: 15, private_pay_rate: 22, private_pay_cpt_rates_json: '{"97151":42,"97153":22,"97155":38,"97156":35}', notes: '', updated_by: '', updated_at: '' },
  rcm_private_invoices: { clinic_id: 1, issue_date: '', due_date: '', subtotal: 0, adjustments_total: 0, total_amount: 0, amount_paid: 0, balance_due: 0, status: 'draft', recipient_name: '', billing_address: '', invoice_email: '', notes: '', sent_at: '', voided_at: '', void_reason: '', history_json: '[]', created_by: '', created_at: '', updated_at: '' },
  rcm_private_invoice_lines: { clinic_id: 1, billing_line_id: null, session_id: null, service_date: '', cpt_code: '97153', description: '', units: 0, rate: 0, adjustment: 0, line_total: 0 },
  rcm_private_invoice_payments: { clinic_id: 1, payment_date: '', amount: 0, method: 'card', reference: '', note: '', is_reversal: 0, reversed_payment_id: null, recorded_by: '', recorded_at: '' }
};

function newUuid() {
  return crypto.randomUUID();
}

function roundMoney(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function roundUnits(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function deriveEncryptionKey(secret) {
  return crypto.createHash('sha256').update(String(secret || 'eba-rcm-dev-key')).digest();
}

function encryptIdentifier(plain, secret) {
  const clean = String(plain || '').trim();
  if (!clean) return '';
  const key = deriveEncryptionKey(secret);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(clean, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1:${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
}

function decryptIdentifier(cipherText, secret) {
  const raw = String(cipherText || '').trim();
  if (!raw) return '';
  if (!raw.startsWith('v1:')) return raw;
  const parts = raw.split(':');
  if (parts.length !== 4) return '';
  try {
    const key = deriveEncryptionKey(secret);
    const iv = Buffer.from(parts[1], 'hex');
    const tag = Buffer.from(parts[2], 'hex');
    const enc = Buffer.from(parts[3], 'hex');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
  } catch {
    return '';
  }
}

function maskIdentifier(last4) {
  const tail = String(last4 || '').replace(/[^a-zA-Z0-9]/g, '').slice(-4);
  return tail ? `••••${tail}` : '••••';
}

function safeJsonParse(raw, fallback) {
  if (raw && typeof raw === 'object') return raw;
  try {
    const parsed = JSON.parse(String(raw || ''));
    return parsed === null || parsed === undefined ? fallback : parsed;
  } catch {
    return fallback;
  }
}

module.exports = {
  ALL_RCM_TABLES,
  RCM_CLIENT_SCOPED_TABLES,
  ABA_CPT_CATALOG,
  ABA_MODIFIER_CATALOG,
  CMS_POS_CATALOG,
  SETTING_TO_POS,
  CARC_CATALOG,
  RCM_SQLITE_DDL,
  RCM_MEMORY_DEFAULTS,
  newUuid,
  roundMoney,
  roundUnits,
  encryptIdentifier,
  decryptIdentifier,
  maskIdentifier,
  safeJsonParse
};
