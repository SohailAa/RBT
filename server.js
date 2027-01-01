const http = require('http');
const net = require('node:net');
const path = require('path');
const crypto = require('crypto');
const { createDatabase, MemoryDB } = require('./lib/db');
const G = require('./lib/generators');
const FB = require('./lib/firebase');
const MFA = require('./lib/mfa');
const { createNativeSessions } = require('./lib/native-sessions');
const { securityHeaders } = require('./lib/http-headers');
const { RCM_SQLITE_DDL, ALL_RCM_TABLES } = require('./lib/rcm/schema');
const { createRcmService } = require('./lib/rcm/service');
const RCM_TABLE_SET = new Set(ALL_RCM_TABLES);

const PORT = process.env.PORT || 3000;
const ON_VERCEL = !!process.env.VERCEL;
const PRODUCTION_MODE = process.env.EBA_PRODUCTION_MODE === '1';
const ALLOW_NON_PG_PROD_TEST = process.env.NODE_ENV === 'test' && process.env.EBA_ALLOW_NON_PG_PROD_TEST === '1';
const API_ONLY = process.env.EBA_API_ONLY === '1';
const SECURITY_HEADERS = securityHeaders(PRODUCTION_MODE, ON_VERCEL || PRODUCTION_MODE);
const serveWeb = API_ONLY ? null : require('./apps/web/server').createWebHandler({
  productionMode: PRODUCTION_MODE, headers: SECURITY_HEADERS
});
const DEMO_MODE = !PRODUCTION_MODE && process.env.EBA_DEMO_MODE !== '0';
const requiresStaffMfa = (user) => PRODUCTION_MODE && user.role !== 'PARENT';
const WEAK_SUPER_ADMIN_PASSWORDS = new Set(['password', '123456', '12345678', 'admin', 'admin123', 'superadmin', 'qwerty', 'changeme']);
const SUPER_ADMIN_ENV_EMAIL = String(process.env.EBA_SUPER_ADMIN_EMAIL || '').trim().toLowerCase();
const SUPER_ADMIN_ENV_PASSWORD = String(process.env.EBA_SUPER_ADMIN_PASSWORD || '').trim();
const SUPER_ADMIN_ENV_NAME = String(process.env.EBA_SUPER_ADMIN_NAME || 'Aazim — EBA Platform Founder').trim();
const SUPER_ADMIN_ENV_CONFIGURED = Boolean(
  SUPER_ADMIN_ENV_EMAIL &&
  SUPER_ADMIN_ENV_PASSWORD &&
  (PRODUCTION_MODE
    ? MFA.validatePasswordStrength(SUPER_ADMIN_ENV_PASSWORD, true).ok
    : SUPER_ADMIN_ENV_PASSWORD.length >= 8) &&
  !WEAK_SUPER_ADMIN_PASSWORDS.has(SUPER_ADMIN_ENV_PASSWORD.toLowerCase())
);
// SECURITY: Demo 1-click Super-Admin is strictly disabled on Vercel, Production, and default client-ready builds.
const ALLOW_DEMO_SUPER_ADMIN = Boolean(
  !PRODUCTION_MODE &&
  !ON_VERCEL &&
  !SUPER_ADMIN_ENV_CONFIGURED &&
  process.env.EBA_ALLOW_DEMO_SUPER_ADMIN === '1'
);
if (SUPER_ADMIN_ENV_EMAIL && SUPER_ADMIN_ENV_PASSWORD && !SUPER_ADMIN_ENV_CONFIGURED) {
  console.warn('[SECURITY WARNING] EBA_SUPER_ADMIN_PASSWORD rejected (must be >= 8 chars and not a default/weak password). Super-Admin login remains disabled.');
}
const HIPAA_IDLE_TIMEOUT_MIN = Math.max(1, Number(process.env.HIPAA_IDLE_TIMEOUT_MIN) || 15);
const HIPAA_IDLE_TIMEOUT_MS = HIPAA_IDLE_TIMEOUT_MIN * 60000;
const SERVER_STARTED_AT = Date.now();
const RAW_SESSION_SECRET = String(process.env.SESSION_SECRET || '').trim();
if (PRODUCTION_MODE && RAW_SESSION_SECRET.length < 32) {
  throw new Error('[SECURITY FATAL] EBA_PRODUCTION_MODE=1 requires SESSION_SECRET environment variable (>= 32 characters).');
}
const dbPath = process.env.EBA_DB_PATH || path.join(__dirname, 'eba.db');
const db = createDatabase(dbPath, { requirePostgres: PRODUCTION_MODE && !ALLOW_NON_PG_PROD_TEST });
const DB_ENGINE = db.engine || (ON_VERCEL ? 'memory' : 'sqlite');
const NATIVE_ENABLED = DB_ENGINE === 'postgres' && process.env.EBA_ENABLE_NATIVE === '1';
const ALLOW_CLIENT_VAULT = !PRODUCTION_MODE && DB_ENGINE !== 'postgres';
// Stateless serverless session carryover: on ephemeral Vercel MemoryDB (non-production), carry server-HMAC-signed
// HttpOnly session metadata (`ebs`) so active users never get randomly logged out across warm/cold serverless instances.
// Strictly disabled in HIPAA production mode, SQLite, and PostgreSQL (where persistent user_sessions is authoritative).
const ALLOW_STATELESS_SESSION_CARRYOVER = Boolean(ON_VERCEL && !PRODUCTION_MODE && DB_ENGINE === 'memory');
const SECRET = RAW_SESSION_SECRET || crypto.randomBytes(32).toString('hex');
const RAW_MFA_ENC_KEY = String(process.env.EBA_MFA_ENCRYPTION_KEY || '').trim();
if (PRODUCTION_MODE && RAW_MFA_ENC_KEY.length < 32 && !ALLOW_NON_PG_PROD_TEST) {
  throw new Error('[SECURITY FATAL] EBA_PRODUCTION_MODE=1 requires dedicated EBA_MFA_ENCRYPTION_KEY (>= 32 characters) separate from SESSION_SECRET.');
}
if (PRODUCTION_MODE && RAW_MFA_ENC_KEY && RAW_MFA_ENC_KEY === RAW_SESSION_SECRET && !ALLOW_NON_PG_PROD_TEST) {
  throw new Error('[SECURITY FATAL] EBA_MFA_ENCRYPTION_KEY must be distinct from SESSION_SECRET so rotating session secrets cannot break 2FA.');
}
if (ON_VERCEL && PRODUCTION_MODE && process.env.EBA_VERCEL_BAA_EXECUTED !== '1' && !ALLOW_NON_PG_PROD_TEST) {
  throw new Error('[SECURITY FATAL] Refusing to run EBA_PRODUCTION_MODE=1 on Vercel without EBA_VERCEL_BAA_EXECUTED=1 (requires signed Vercel Enterprise HIPAA BAA).');
}
const MFA_ENC_KEY = RAW_MFA_ENC_KEY || SECRET;
if (!RAW_SESSION_SECRET && process.env.NODE_ENV !== 'test') {
  console.warn('[SECURITY WARNING] SESSION_SECRET env var is not set; using ephemeral per-boot random secret. Set SESSION_SECRET (>= 32 chars) in Vercel/Cloud Run for persistent sessions.');
}
// Standalone production API verifies its schema and skips the legacy startup DDL.
if (!db.schemaManagedExternally) {
  db.exec('PRAGMA foreign_keys = ON');
  db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, name TEXT, email TEXT UNIQUE, pw TEXT, role TEXT, firebase_uid TEXT DEFAULT '', created_at TEXT DEFAULT '', clinic_id INTEGER DEFAULT 1, status TEXT DEFAULT 'active', disabled_at TEXT DEFAULT '', mfa_enabled INTEGER DEFAULT 0, mfa_secret TEXT DEFAULT '', mfa_recovery_hashes TEXT DEFAULT '[]', mfa_last_step INTEGER DEFAULT 0, password_updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS user_sessions(jti TEXT PRIMARY KEY, user_id INTEGER, clinic_id INTEGER DEFAULT 1, created_at TEXT, last_activity_at TEXT, expires_at TEXT, revoked_at TEXT DEFAULT '', ip_address TEXT DEFAULT '', user_agent TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS password_reset_tokens(token_hash TEXT PRIMARY KEY, user_id INTEGER, clinic_id INTEGER DEFAULT 1, issued_by TEXT DEFAULT '', created_at TEXT, expires_at TEXT, used_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS mfa_consumed_challenges(cid TEXT PRIMARY KEY, expires_at INTEGER);
CREATE TABLE IF NOT EXISTS rate_limits(bucket_key TEXT PRIMARY KEY, hits_json TEXT DEFAULT '[]', updated_at INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS clients(id INTEGER PRIMARY KEY, name TEXT, dob TEXT, diagnosis TEXT, guardian TEXT, school TEXT, emergency TEXT, insurance TEXT, reinforcers TEXT, sensory TEXT, triggers TEXT, communication TEXT, crisis_plan TEXT, address TEXT DEFAULT '', meeting_point TEXT DEFAULT '', parent_id INTEGER, clinic_id INTEGER DEFAULT 1, status TEXT DEFAULT 'active', archived_at TEXT DEFAULT '', archived_by TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS assignments(client_id INTEGER, user_id INTEGER);
CREATE TABLE IF NOT EXISTS goals(id INTEGER PRIMARY KEY, client_id INTEGER, title TEXT, baseline INTEGER, target INTEGER, status TEXT DEFAULT 'active', domain TEXT DEFAULT 'DTT / Skill Acquisition', prompt_strategy TEXT DEFAULT 'Least-to-Most', scoring_rule TEXT DEFAULT 'independent_only', mastery_sessions INTEGER DEFAULT 3);
CREATE TABLE IF NOT EXISTS plans(id INTEGER PRIMARY KEY, client_id INTEGER, behavior TEXT, data TEXT, status TEXT DEFAULT 'draft', approved_by TEXT);
CREATE TABLE IF NOT EXISTS stories(id INTEGER PRIMARY KEY, client_id INTEGER, inputs TEXT, content TEXT, status TEXT DEFAULT 'draft', approved_by TEXT, token TEXT, expires_at TEXT DEFAULT '', access_pin TEXT DEFAULT '', read_logs TEXT DEFAULT '[]');
CREATE TABLE IF NOT EXISTS appointments(id INTEGER PRIMARY KEY, client_id INTEGER, user_id INTEGER, start TEXT, end TEXT, role TEXT, setting TEXT, bcba_id INTEGER, bcba_attending INTEGER DEFAULT 0, bcba_attend_start TEXT DEFAULT '', bcba_attend_end TEXT DEFAULT '', bcba_attend_mode TEXT DEFAULT 'In-Person', bcba_attend_note TEXT DEFAULT '', bcba_confirmed_at TEXT DEFAULT '', status TEXT DEFAULT 'scheduled', series_id TEXT DEFAULT '', series_meta_json TEXT DEFAULT '{}', buffer_min INTEGER DEFAULT 0, address TEXT DEFAULT '', location_detail TEXT DEFAULT '', meeting_point TEXT DEFAULT '', notes TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_by TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY, key TEXT UNIQUE, value_json TEXT DEFAULT '{}', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY, appointment_id INTEGER, client_id INTEGER, user_id INTEGER, start TEXT, end TEXT, units INTEGER, note TEXT DEFAULT '', note_status TEXT DEFAULT 'none', signed_by TEXT, submitted_by TEXT, rbt_signed_at TEXT, bcba_signed_at TEXT, attendance_status TEXT DEFAULT 'Completed', barriers TEXT DEFAULT '', breaks_count INTEGER DEFAULT 0, break_started_at TEXT DEFAULT '', pauses_count INTEGER DEFAULT 0, pause_started_at TEXT DEFAULT '', total_break_sec INTEGER DEFAULT 0, total_pause_sec INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS trials(id INTEGER PRIMARY KEY, session_id INTEGER, goal_id INTEGER, level TEXT, ts TEXT, trial_type TEXT DEFAULT 'acquisition', notes TEXT DEFAULT '', user_id INTEGER, observed_at TEXT DEFAULT '', recorded_at TEXT DEFAULT '', original_value_json TEXT DEFAULT '', edit_history_json TEXT DEFAULT '[]');
CREATE TABLE IF NOT EXISTS authorizations(id INTEGER PRIMARY KEY, client_id INTEGER, code TEXT, authorized INTEGER, used INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS abc_logs(id INTEGER PRIMARY KEY, client_id INTEGER, session_id INTEGER, user_id INTEGER, ts TEXT, antecedent TEXT, behavior TEXT, consequence TEXT, perceived_function TEXT, notes TEXT, setting TEXT DEFAULT 'School', activity TEXT DEFAULT 'Structured Tabletop', people_present TEXT DEFAULT 'RBT, Peer', intensity TEXT DEFAULT 'Moderate', duration_sec INTEGER DEFAULT 0, start_ts TEXT DEFAULT '', end_ts TEXT DEFAULT '', observed_at TEXT DEFAULT '', recorded_at TEXT DEFAULT '', original_value_json TEXT DEFAULT '', edit_history_json TEXT DEFAULT '[]');
CREATE TABLE IF NOT EXISTS supervision_logs(id INTEGER PRIMARY KEY, client_id INTEGER, bcba_id INTEGER, rbt_id INTEGER, session_id INTEGER, ts TEXT, minutes INTEGER, type TEXT, notes TEXT);
CREATE TABLE IF NOT EXISTS behavior_programs(id INTEGER PRIMARY KEY, client_id INTEGER, name TEXT, definition TEXT, measurement_type TEXT DEFAULT 'frequency', function_hypothesis TEXT DEFAULT 'Escape', intensity_criteria TEXT, onset_criteria TEXT DEFAULT '', offset_criteria TEXT DEFAULT '', examples TEXT DEFAULT '', non_examples TEXT DEFAULT '', baseline_data TEXT DEFAULT '', baseline_rate REAL DEFAULT 0, target_rate REAL DEFAULT 0, reduction_goal TEXT DEFAULT '', replacement_skill_goal TEXT DEFAULT '', mastery_criteria TEXT DEFAULT '', measurement_methods_json TEXT DEFAULT '[]', version INTEGER DEFAULT 1, version_history_json TEXT DEFAULT '[]', updated_at TEXT DEFAULT '', updated_by TEXT DEFAULT '', status TEXT DEFAULT 'active');
CREATE TABLE IF NOT EXISTS behavior_events(id INTEGER PRIMARY KEY, client_id INTEGER, session_id INTEGER, behavior_id INTEGER, behavior_name TEXT, user_id INTEGER, ts TEXT, measurement_type TEXT DEFAULT 'frequency', count INTEGER DEFAULT 1, duration_sec INTEGER DEFAULT 0, latency_sec INTEGER DEFAULT 0, irt_sec INTEGER DEFAULT 0, interval_total INTEGER DEFAULT 0, interval_occurred INTEGER DEFAULT 0, intensity TEXT DEFAULT 'Moderate', setting TEXT DEFAULT 'School', activity TEXT DEFAULT 'Structured Tabletop', people_present TEXT DEFAULT 'RBT, Peer', notes TEXT DEFAULT '', definition_version INTEGER DEFAULT 1, definition_snapshot TEXT DEFAULT '', start_ts TEXT DEFAULT '', end_ts TEXT DEFAULT '', observed_at TEXT DEFAULT '', recorded_at TEXT DEFAULT '', original_value_json TEXT DEFAULT '', edit_history_json TEXT DEFAULT '[]');
CREATE TABLE IF NOT EXISTS session_events(id INTEGER PRIMARY KEY, session_id INTEGER, client_id INTEGER, user_id INTEGER, event_type TEXT DEFAULT 'BEHAVIOR_EVENT', ref_entity_type TEXT DEFAULT '', ref_entity_id INTEGER, label TEXT DEFAULT '', start_ts TEXT DEFAULT '', end_ts TEXT DEFAULT '', duration_sec INTEGER DEFAULT 0, observed_at TEXT DEFAULT '', recorded_at TEXT DEFAULT '', notes TEXT DEFAULT '', value_json TEXT DEFAULT '{}', original_value_json TEXT DEFAULT '{}', edit_history_json TEXT DEFAULT '[]', meta_json TEXT DEFAULT '{}', user_name TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS task_analyses(id INTEGER PRIMARY KEY, client_id INTEGER, title TEXT, chaining_type TEXT DEFAULT 'Forward Chaining', steps_json TEXT DEFAULT '[]', logs_json TEXT DEFAULT '[]', status TEXT DEFAULT 'active');
CREATE TABLE IF NOT EXISTS fidelity_ioa_logs(id INTEGER PRIMARY KEY, client_id INTEGER, session_id INTEGER, bcba_id INTEGER, rbt_id INTEGER, ts TEXT, log_type TEXT DEFAULT 'both', fidelity_pct INTEGER DEFAULT 100, ioa_pct INTEGER DEFAULT 100, data_json TEXT DEFAULT '{}', notes TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS audit_logs(id INTEGER PRIMARY KEY, ts TEXT, clinic_id INTEGER DEFAULT 0, user_id INTEGER, user_name TEXT, user_role TEXT DEFAULT '', client_id INTEGER, session_id INTEGER, entity_type TEXT, entity_id INTEGER, action TEXT, outcome TEXT DEFAULT 'SUCCESS', phi_access INTEGER DEFAULT 0, ip_address TEXT DEFAULT '', user_agent TEXT DEFAULT '', details TEXT);
CREATE TABLE IF NOT EXISTS leads(id INTEGER PRIMARY KEY, name TEXT, email TEXT, phone TEXT, clinic_name TEXT, caseload_size TEXT, current_software TEXT, message TEXT, status TEXT DEFAULT 'new', notes TEXT DEFAULT '', created_at TEXT);
CREATE TABLE IF NOT EXISTS facility_models(id INTEGER PRIMARY KEY, name TEXT, subtitle TEXT, is_default INTEGER DEFAULT 0, config_json TEXT DEFAULT '{}', updated_at TEXT);
CREATE TABLE IF NOT EXISTS facility_signups(id INTEGER PRIMARY KEY, child_name TEXT, age INTEGER, diagnosis TEXT, tier TEXT, weekly_hours INTEGER, payer TEXT, cohort TEXT, gym_track TEXT, enrollment_status TEXT DEFAULT 'committed', target_month INTEGER DEFAULT 1, notes TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS clinic_licenses(id INTEGER PRIMARY KEY, clinic_id INTEGER DEFAULT 1, clinic_name TEXT, contact_name TEXT, contact_email TEXT, tier TEXT DEFAULT 'growth', status TEXT DEFAULT 'active', license_key TEXT UNIQUE, base_fee INTEGER DEFAULT 599, max_clients INTEGER DEFAULT 40, per_client_fee INTEGER DEFAULT 15, max_seats INTEGER DEFAULT 20, per_seat_fee INTEGER DEFAULT 24, billing_cycle TEXT DEFAULT 'annual', is_primary INTEGER DEFAULT 0, issued_at TEXT, expires_at TEXT, msa_signed_by TEXT DEFAULT '', msa_signed_at TEXT DEFAULT '', baa_signed_by TEXT DEFAULT '', baa_signed_at TEXT DEFAULT '', eula_accepted_by TEXT DEFAULT '', eula_accepted_at TEXT DEFAULT '', notes TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS clinics(id INTEGER PRIMARY KEY, name TEXT, slug TEXT, owner_email TEXT, status TEXT DEFAULT 'active', plan_tier TEXT DEFAULT 'growth', billing_cycle TEXT DEFAULT 'annual', onboarding_status TEXT DEFAULT 'pilot', baa_status TEXT DEFAULT 'pending', require_mfa INTEGER DEFAULT 1, current_period_end TEXT DEFAULT '', license_id INTEGER, created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS staff_invites(id INTEGER PRIMARY KEY, clinic_id INTEGER DEFAULT 1, email TEXT, name TEXT, role TEXT DEFAULT 'RBT', token TEXT UNIQUE, invited_by TEXT DEFAULT '', expires_at TEXT DEFAULT '', accepted_at TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS client_assessments(id INTEGER PRIMARY KEY, client_id INTEGER, assessment_ref_id TEXT, assessment_name TEXT, edition TEXT DEFAULT '', assessor_name TEXT DEFAULT '', assessor_role TEXT DEFAULT 'BCBA', assessment_date TEXT DEFAULT '', report_date TEXT DEFAULT '', status TEXT DEFAULT 'Completed', notes TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS assessment_findings(id INTEGER PRIMARY KEY, client_id INTEGER, assessment_id INTEGER, assessment_name TEXT, domain TEXT, finding_text TEXT, result_value TEXT DEFAULT '', evidence_source TEXT DEFAULT '', context TEXT DEFAULT '', strengths TEXT DEFAULT '', support_needs TEXT DEFAULT '', missing_info_flag TEXT DEFAULT '', priority_status TEXT DEFAULT 'priority_goal', entered_by TEXT DEFAULT '', created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS smart_goal_drafts(id INTEGER PRIMARY KEY, client_id INTEGER, finding_id INTEGER, goal_type TEXT DEFAULT 'skill_acquisition', raw_goal_text TEXT DEFAULT '', refined_goal_text TEXT DEFAULT '', domain TEXT DEFAULT 'Skill Acquisition', operational_definition TEXT DEFAULT '', onset_criteria TEXT DEFAULT '', offset_criteria TEXT DEFAULT '', episode_rule TEXT DEFAULT '', examples TEXT DEFAULT '', non_examples TEXT DEFAULT '', exclusions TEXT DEFAULT '', primary_measurement TEXT DEFAULT 'trial_by_trial', secondary_measurement TEXT DEFAULT '', measurement_rationale TEXT DEFAULT '', data_fields_json TEXT DEFAULT '[]', sample_rows_json TEXT DEFAULT '[]', clarity_json TEXT DEFAULT '{}', baseline_data TEXT DEFAULT '', mastery_criteria TEXT DEFAULT '', status TEXT DEFAULT 'draft', created_by TEXT DEFAULT '', approved_by TEXT DEFAULT '', approved_at TEXT DEFAULT '', activated_entity_type TEXT DEFAULT '', activated_entity_id INTEGER, created_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS reauth_reports(id INTEGER PRIMARY KEY, client_id INTEGER, clinic_id INTEGER DEFAULT 1, report_type TEXT DEFAULT 'reassessment_update', title TEXT DEFAULT '', report_date TEXT DEFAULT '', period_start TEXT DEFAULT '', period_end TEXT DEFAULT '', next_review_date TEXT DEFAULT '', assessment_tool TEXT DEFAULT 'ABLLS-R', status TEXT DEFAULT 'draft', bcba_signed_by TEXT DEFAULT '', bcba_signed_at TEXT DEFAULT '', submitted_at TEXT DEFAULT '', created_by TEXT DEFAULT '', created_at TEXT DEFAULT '', updated_at TEXT DEFAULT '', version INTEGER DEFAULT 1, data_json TEXT DEFAULT '{}');
CREATE TABLE IF NOT EXISTS staff_profiles(id INTEGER PRIMARY KEY, user_id INTEGER UNIQUE, clinic_id INTEGER DEFAULT 1, staff_code TEXT DEFAULT '', job_title TEXT DEFAULT '', role_template TEXT DEFAULT 'RBT', phone TEXT DEFAULT '', employment_status TEXT DEFAULT 'Active', employment_type TEXT DEFAULT 'Full-Time', hire_date TEXT DEFAULT '', work_locations TEXT DEFAULT 'Clinic, Home, School', credential_type TEXT DEFAULT 'BACB RBT', issuing_org TEXT DEFAULT 'BACB', cert_number TEXT DEFAULT '', cert_status TEXT DEFAULT 'pending_verification', cert_issue_date TEXT DEFAULT '', cert_expiration_date TEXT DEFAULT '', state_license_number TEXT DEFAULT '', state_license_state TEXT DEFAULT '', state_license_expiration TEXT DEFAULT '', cpr_status TEXT DEFAULT 'pending_verification', cpr_expiration_date TEXT DEFAULT '', background_status TEXT DEFAULT 'pending_verification', background_verified_date TEXT DEFAULT '', competency_status TEXT DEFAULT 'pending_verification', competency_date TEXT DEFAULT '', required_trainings_json TEXT DEFAULT '[]', npi_number TEXT DEFAULT '', payer_enrollment_status TEXT DEFAULT 'not_required', payer_enrollment_effective_date TEXT DEFAULT '', payer_notes TEXT DEFAULT '', supervising_bcba_id INTEGER, primary_service_code TEXT DEFAULT '97153', approved_service_codes TEXT DEFAULT '97153', supervision_requirement_pct INTEGER DEFAULT 5, supervision_requirement_note TEXT DEFAULT 'Configured by agency (5% BACB monthly minimum)', caseload_capacity INTEGER DEFAULT 4, verified_by TEXT DEFAULT '', verified_at TEXT DEFAULT '', verification_note TEXT DEFAULT '', updated_by TEXT DEFAULT '', updated_at TEXT DEFAULT '');
CREATE TABLE IF NOT EXISTS staff_documents(id INTEGER PRIMARY KEY, user_id INTEGER, clinic_id INTEGER DEFAULT 1, doc_type TEXT DEFAULT 'rbt_certification', title TEXT DEFAULT '', file_name TEXT DEFAULT '', mime_type TEXT DEFAULT '', file_data_url TEXT DEFAULT '', version INTEGER DEFAULT 1, status TEXT DEFAULT 'pending_verification', issue_date TEXT DEFAULT '', expiration_date TEXT DEFAULT '', uploaded_by TEXT DEFAULT '', uploaded_at TEXT DEFAULT '', reviewer_name TEXT DEFAULT '', reviewed_at TEXT DEFAULT '', review_note TEXT DEFAULT '');
`);
  db.exec(RCM_SQLITE_DDL);
  try { db.exec('ALTER TABLE rcm_billing_lines ADD COLUMN appointment_id INTEGER'); } catch (e) {}
  try { db.exec("ALTER TABLE rcm_billing_lines ADD COLUMN billing_type TEXT DEFAULT 'insurance'"); } catch (e) {}
  try { db.exec("ALTER TABLE rcm_billing_lines ADD COLUMN review_status TEXT DEFAULT 'draft'"); } catch (e) {}
  try { db.exec('ALTER TABLE rcm_billing_lines ADD COLUMN invoice_id INTEGER'); } catch (e) {}
  try { db.exec("ALTER TABLE rcm_billing_lines ADD COLUMN override_reason TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE rcm_billing_lines ADD COLUMN override_by TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE rcm_billing_lines ADD COLUMN override_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN firebase_uid TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE staff_invites ADD COLUMN token_hash TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN created_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN clinic_id INTEGER DEFAULT 1"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN mfa_enabled INTEGER DEFAULT 0"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN mfa_secret TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN mfa_recovery_hashes TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN mfa_last_step INTEGER DEFAULT 0"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN status TEXT DEFAULT 'active'"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN disabled_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE users ADD COLUMN password_updated_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE clients ADD COLUMN clinic_id INTEGER DEFAULT 1"); } catch (e) {}
  try { db.exec("ALTER TABLE clients ADD COLUMN status TEXT DEFAULT 'active'"); } catch (e) {}
  try { db.exec("ALTER TABLE clients ADD COLUMN archived_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE clients ADD COLUMN archived_by TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE clinics ADD COLUMN require_mfa INTEGER DEFAULT 1"); } catch (e) {}
  try { db.exec("ALTER TABLE clients ADD COLUMN address TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE clients ADD COLUMN meeting_point TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE clinic_licenses ADD COLUMN clinic_id INTEGER DEFAULT 1"); } catch (e) {}
  try { db.exec("ALTER TABLE stories ADD COLUMN expires_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE stories ADD COLUMN access_pin TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE stories ADD COLUMN read_logs TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec("ALTER TABLE audit_logs ADD COLUMN clinic_id INTEGER DEFAULT 0"); } catch (e) {}
  try { db.exec("ALTER TABLE audit_logs ADD COLUMN user_role TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE audit_logs ADD COLUMN outcome TEXT DEFAULT 'SUCCESS'"); } catch (e) {}
  try { db.exec("ALTER TABLE audit_logs ADD COLUMN phi_access INTEGER DEFAULT 0"); } catch (e) {}
  try { db.exec("ALTER TABLE audit_logs ADD COLUMN ip_address TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE audit_logs ADD COLUMN user_agent TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN operational_definition TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN onset_criteria TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN offset_criteria TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN examples TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN non_examples TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN measurement_type TEXT DEFAULT 'trial_by_trial'"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN secondary_measurement TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN data_fields_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec('ALTER TABLE goals ADD COLUMN linked_finding_id INTEGER'); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN approved_by TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN approved_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE leads ADD COLUMN status TEXT DEFAULT 'new'"); } catch (e) {}
  try { db.exec("ALTER TABLE leads ADD COLUMN notes TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec('ALTER TABLE clients ADD COLUMN communication TEXT'); } catch (e) {}
  try { db.exec('ALTER TABLE clients ADD COLUMN crisis_plan TEXT'); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN submitted_by TEXT'); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN rbt_signed_at TEXT'); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN bcba_signed_at TEXT'); } catch (e) {}
  try { db.exec("ALTER TABLE sessions ADD COLUMN attendance_status TEXT DEFAULT 'Completed'"); } catch (e) {}
  try { db.exec("ALTER TABLE sessions ADD COLUMN barriers TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN domain TEXT DEFAULT 'DTT / Skill Acquisition'"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN prompt_strategy TEXT DEFAULT 'Least-to-Most'"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN scoring_rule TEXT DEFAULT 'independent_only'"); } catch (e) {}
  try { db.exec('ALTER TABLE goals ADD COLUMN mastery_sessions INTEGER DEFAULT 3'); } catch (e) {}
  try { db.exec("ALTER TABLE trials ADD COLUMN trial_type TEXT DEFAULT 'acquisition'"); } catch (e) {}
  try { db.exec("ALTER TABLE trials ADD COLUMN notes TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec('ALTER TABLE trials ADD COLUMN user_id INTEGER'); } catch (e) {}
  try { db.exec("ALTER TABLE trials ADD COLUMN observed_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE trials ADD COLUMN recorded_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE trials ADD COLUMN original_value_json TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE trials ADD COLUMN edit_history_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN setting TEXT DEFAULT 'School'"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN activity TEXT DEFAULT 'Structured Tabletop'"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN people_present TEXT DEFAULT 'RBT, Peer'"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN intensity TEXT DEFAULT 'Moderate'"); } catch (e) {}
  try { db.exec('ALTER TABLE abc_logs ADD COLUMN duration_sec INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN start_ts TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN end_ts TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN observed_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN recorded_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN original_value_json TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE abc_logs ADD COLUMN edit_history_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN onset_criteria TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN offset_criteria TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN examples TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN non_examples TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN baseline_data TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec('ALTER TABLE behavior_programs ADD COLUMN baseline_rate REAL DEFAULT 0'); } catch (e) {}
  try { db.exec('ALTER TABLE behavior_programs ADD COLUMN target_rate REAL DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN reduction_goal TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN replacement_skill_goal TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN mastery_criteria TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN measurement_methods_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec('ALTER TABLE behavior_programs ADD COLUMN version INTEGER DEFAULT 1'); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN version_history_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN updated_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_programs ADD COLUMN updated_by TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec('ALTER TABLE behavior_events ADD COLUMN definition_version INTEGER DEFAULT 1'); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN definition_snapshot TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN start_ts TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN end_ts TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN observed_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN recorded_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN original_value_json TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE behavior_events ADD COLUMN edit_history_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec("ALTER TABLE goals ADD COLUMN configured_prompts TEXT DEFAULT 'I,V,G'"); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN breaks_count INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE sessions ADD COLUMN break_started_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN pauses_count INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE sessions ADD COLUMN pause_started_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN total_break_sec INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec('ALTER TABLE sessions ADD COLUMN total_pause_sec INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE session_events ADD COLUMN notes TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE session_events ADD COLUMN meta_json TEXT DEFAULT '{}'"); } catch (e) {}
  try { db.exec("ALTER TABLE session_events ADD COLUMN original_value_json TEXT DEFAULT '{}'"); } catch (e) {}
  try { db.exec("ALTER TABLE session_events ADD COLUMN edit_history_json TEXT DEFAULT '[]'"); } catch (e) {}
  try { db.exec('ALTER TABLE appointments ADD COLUMN bcba_id INTEGER'); } catch (e) {}
  try { db.exec('ALTER TABLE appointments ADD COLUMN bcba_attending INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN bcba_attend_start TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN bcba_attend_end TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN bcba_attend_mode TEXT DEFAULT 'In-Person'"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN bcba_attend_note TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN bcba_confirmed_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN status TEXT DEFAULT 'scheduled'"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN series_id TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN series_meta_json TEXT DEFAULT '{}'"); } catch (e) {}
  try { db.exec('ALTER TABLE appointments ADD COLUMN buffer_min INTEGER DEFAULT 0'); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN address TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN location_detail TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN meeting_point TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN notes TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN created_by TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN created_at TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN updated_by TEXT DEFAULT ''"); } catch (e) {}
  try { db.exec("ALTER TABLE appointments ADD COLUMN updated_at TEXT DEFAULT ''"); } catch (e) {}
}

// ---------- helpers ----------
let isSeeding = false;
let syncPending = false;
function scheduleVaultSave() {
  if (isSeeding || syncPending) return;
  syncPending = true;
  queueMicrotask(() => {
    syncPending = false;
    FB.saveVaultSnapshot(db);
  });
}
const getLocalDate = (d = new Date()) => {
  const y = d.getFullYear(), m = String(d.getMonth() + 1).padStart(2, '0'), day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
};
const hash = (p) => { const s = crypto.randomBytes(16).toString('hex'); return s + ':' + crypto.scryptSync(p, s, 32).toString('hex'); };
const verify = (p, h) => {
  if (!h || typeof h !== 'string' || !h.includes(':')) return false;
  const [s, k] = h.split(':');
  if (!s || !k) return false;
  const derived = crypto.scryptSync(p, s, 32).toString('hex');
  return MFA.timingSafeEqualStr(derived, k);
};
const all = (sql, ...a) => db.prepare(sql).all(...a);
const get = (sql, ...a) => db.prepare(sql).get(...a);
const run = (sql, ...a) => {
  const res = db.prepare(sql).run(...a);
  scheduleVaultSave();
  return res;
};
const parse = (s) => { try { return JSON.parse(s); } catch { return null; } };
const logAudit = (u, { client_id = null, session_id = null, entity_type = 'record', entity_id = null, action = 'UPDATE', outcome = 'SUCCESS', phi_access = undefined, ip_address = '', user_agent = '', details = '', clinic_id = null, request = '', required = false } = {}) => {
  try {
    const effClinic = clinic_id !== null && clinic_id !== undefined
      ? Number(clinic_id)
      : (u ? (u.role === 'SUPER_ADMIN' ? 0 : (Number(u.clinic_id) || 1)) : 0);
    const effPhi = phi_access === undefined ? (client_id ? 1 : 0) : (phi_access ? 1 : 0);
    run(
      'INSERT INTO audit_logs(ts,clinic_id,user_id,user_name,user_role,client_id,session_id,entity_type,entity_id,action,outcome,phi_access,ip_address,user_agent,details) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      new Date().toISOString(),
      effClinic,
      u ? (u.id || 0) : 0,
      PRODUCTION_MODE ? '' : (u ? (u.name || 'System') : 'System'),
      u ? (u.role || '') : 'SYSTEM',
      client_id,
      session_id,
      entity_type,
      entity_id,
      action,
      outcome,
      effPhi,
      String(ip_address || '').slice(0, 64),
      PRODUCTION_MODE ? '' : String(user_agent || '').slice(0, 180),
      PRODUCTION_MODE ? request : details
    );
    return true;
  } catch {
    console.error(JSON.stringify({ event: 'EBA_AUDIT_WRITE_FAILED', action, entity_type, outcome, request }));
    if (PRODUCTION_MODE && required) bad(503, 'Service temporarily unavailable. Please try again.');
    return false;
  }
};
// Signed revocable session tokens (HIPAA §164.312(a)(2)(iii)): uid.expiry.jti.hmac
const sign = (s) => crypto.createHmac('sha256', SECRET).update(s).digest('hex');
const makeToken = (uid, ctx = null, { mfaVerified = false, enrollment = false } = {}) => {
  const exp = Date.now() + (enrollment ? 20 * 60000 : 8 * 3600e3);
  const prefix = mfaVerified ? 'ses_mfa_' : enrollment ? 'ses_enroll_' : 'ses_';
  const jti = prefix + crypto.randomBytes(12).toString('hex');
  const nowIso = new Date().toISOString();
  const expIso = new Date(exp).toISOString();
  const usr = get('SELECT clinic_id,role FROM users WHERE id=?', uid);
  const clinicId = usr ? (usr.role === 'SUPER_ADMIN' ? 0 : (Number(usr.clinic_id) || 1)) : 1;
  const ip = ctx && ctx.ip ? String(ctx.ip) : '';
  const ua = ctx && ctx.userAgent ? String(ctx.userAgent).slice(0, 180) : '';
  try {
    run(
      'INSERT INTO user_sessions(jti,user_id,clinic_id,created_at,last_activity_at,expires_at,revoked_at,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',
      jti, uid, clinicId, nowIso, nowIso, expIso, '', ip, ua
    );
  } catch (error) {
    if (PRODUCTION_MODE) throw error;
  }
  const p = `${uid}.${exp}.${jti}`;
  return `${p}.${sign(p)}`;
};
const parseTokenParts = (t) => {
  const parts = String(t || '').split('.');
  // SECURITY: Strictly require 4-part revocable session tokens (uid.exp.jti.hmac); legacy 3-part tokens are rejected.
  if (parts.length !== 4) return null;
  const [uid, exp, jti, sig] = parts;
  if (!uid || !exp || !jti || !sig) return null;
  if (!MFA.timingSafeEqualStr(sign(`${uid}.${exp}.${jti}`), sig) || Date.now() > +exp) return null;
  return { uid: +uid, exp: +exp, jti };
};
const readToken = (t) => {
  const parsed = parseTokenParts(t);
  return parsed ? parsed.uid : null;
};
function makeSealedSessionToken(usr, jti, expMs, iatMs = Date.now(), actMs = Date.now(), tokUid = null) {
  if (!usr || !jti || !expMs) return '';
  const clinicId = usr.role === 'SUPER_ADMIN' ? 0 : (Number(usr.clinic_id) || 1);
  const payloadObj = {
    v: 1,
    uid: Number(tokUid || usr.id),
    jti: String(jti),
    cid: clinicId,
    role: String(usr.role || 'BCBA'),
    email: String(usr.email || '').trim().toLowerCase(),
    name: String(usr.name || 'Clinician').slice(0, 120),
    fbUid: String(usr.firebase_uid || ''),
    iat: Number(iatMs) || Date.now(),
    act: Number(actMs) || Date.now(),
    exp: Number(expMs)
  };
  const b64 = Buffer.from(JSON.stringify(payloadObj), 'utf8').toString('base64url');
  return `${b64}.${sign('EBA-SESS-V1:' + b64)}`;
}
function parseSealedSessionToken(raw) {
  if (!raw || typeof raw !== 'string') return null;
  const dot = raw.lastIndexOf('.');
  if (dot <= 0) return null;
  const b64 = raw.slice(0, dot);
  const sig = raw.slice(dot + 1);
  if (!b64 || !sig) return null;
  if (!MFA.timingSafeEqualStr(sign('EBA-SESS-V1:' + b64), sig)) return null;
  try {
    const obj = JSON.parse(Buffer.from(b64, 'base64url').toString('utf8'));
    if (!obj || obj.v !== 1 || !obj.uid || !obj.jti || !obj.exp || !obj.email) return null;
    if (Date.now() > Number(obj.exp)) return null;
    return obj;
  } catch (e) {
    return null;
  }
}
function buildSealedSessionCookie(usr, jti, expMs, iatMs, actMs, ctx = null, tokUid = null) {
  const val = makeSealedSessionToken(usr, jti, expMs, iatMs, actMs, tokUid);
  if (!val) return '';
  const isHttps = ON_VERCEL || PRODUCTION_MODE || (ctx && String(ctx.origin || '').startsWith('https://'));
  const sec = isHttps ? '; Secure' : '';
  const maxAge = Math.max(60, Math.min(28800, Math.floor((Number(expMs) - Date.now()) / 1000)));
  return `ebs=${val}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}${sec}`;
}
function isSealedRolePermitted(sealed) {
  if (!sealed || !sealed.role) return false;
  if (['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER', 'PARENT'].includes(sealed.role)) return true;
  if (sealed.role === 'SUPER_ADMIN') {
    return Boolean(ALLOW_DEMO_SUPER_ADMIN || (SUPER_ADMIN_ENV_CONFIGURED && sealed.email === SUPER_ADMIN_ENV_EMAIL));
  }
  return false;
}
function rehydrateStatelessUserIfNeeded(uid, sealed) {
  let user = uid ? get('SELECT id,name,role,email,firebase_uid,clinic_id,status,mfa_enabled FROM users WHERE id=?', uid) : null;
  if (!ALLOW_STATELESS_SESSION_CARRYOVER || !sealed || !sealed.email || !isSealedRolePermitted(sealed)) {
    return user;
  }
  const sealedEmail = String(sealed.email).trim().toLowerCase();
  if (user && String(user.email || '').trim().toLowerCase() === sealedEmail) {
    return user;
  }
  let byEmail = get('SELECT id,name,role,email,firebase_uid,clinic_id,status,mfa_enabled FROM users WHERE email=?', sealedEmail);
  if (byEmail) return byEmail;
  const cid = sealed.role === 'SUPER_ADMIN' ? 0 : (Number(sealed.cid) || 1);
  const nowIso = new Date().toISOString();
  const placeholderPw = hash(crypto.randomBytes(24).toString('hex'));
  const targetId = Number(sealed.uid) || Number(uid) || 0;
  try {
    if (targetId > 0 && !get('SELECT 1 x FROM users WHERE id=?', targetId)) {
      run(
        'INSERT INTO users(id,name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?,?)',
        targetId, sealed.name || sealedEmail.split('@')[0], sealedEmail, placeholderPw,
        sealed.role, sealed.fbUid || FB.generateFirebaseUid(sealedEmail), nowIso, cid
      );
    } else {
      run(
        'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
        sealed.name || sealedEmail.split('@')[0], sealedEmail, placeholderPw,
        sealed.role, sealed.fbUid || FB.generateFirebaseUid(sealedEmail), nowIso, cid
      );
    }
    byEmail = get('SELECT id,name,role,email,firebase_uid,clinic_id,status,mfa_enabled FROM users WHERE email=?', sealedEmail);
    if (byEmail && byEmail.role === 'RBT' && DEMO_MODE && cid === 1) {
      const clientsList = all('SELECT id,clinic_id FROM clients').filter((c) => (Number(c.clinic_id) || 1) === 1);
      clientsList.forEach((c) => {
        if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', c.id, byEmail.id)) {
          run('INSERT INTO assignments VALUES(?,?)', c.id, byEmail.id);
        }
      });
    }
    return byEmail;
  } catch (e) {
    return get('SELECT id,name,role,email,firebase_uid,clinic_id,status,mfa_enabled FROM users WHERE email=?', sealedEmail) || user;
  }
}
function validateActiveSession(t, ebsCookie = '', ctx = null) {
  const parsed = parseTokenParts(t);
  if (!parsed || !parsed.jti) return { valid: false, uid: null, jti: '', code: 'INVALID_TOKEN' };
  let sealed = null;
  if (ALLOW_STATELESS_SESSION_CARRYOVER && ebsCookie) {
    const cand = parseSealedSessionToken(ebsCookie);
    if (
      cand &&
      cand.jti === parsed.jti &&
      Number(cand.uid) === Number(parsed.uid) &&
      Number(cand.exp) === Number(parsed.exp) &&
      isSealedRolePermitted(cand)
    ) {
      sealed = cand;
    }
  }
  const row = get('SELECT * FROM user_sessions WHERE jti=?', parsed.jti);
  // SECURITY: Fail closed whenever a session jti does not exist in user_sessions, except on ephemeral
  // non-production serverless MemoryDB when accompanied by a server-HMAC-signed HttpOnly `ebs` session cookie.
  if (!row) {
    if (!ALLOW_STATELESS_SESSION_CARRYOVER || !sealed) {
      return { valid: false, uid: null, jti: parsed.jti, code: 'SESSION_REVOKED', reason: 'Session expired or no longer valid. Please sign in again.' };
    }
    const sealedLastActMs = Number(sealed.act || sealed.iat || 0);
    if (!sealedLastActMs || Date.now() - sealedLastActMs > HIPAA_IDLE_TIMEOUT_MS) {
      return { valid: false, uid: null, jti: parsed.jti, code: 'IDLE_TIMEOUT', reason: `Session locked after ${HIPAA_IDLE_TIMEOUT_MIN} minutes of inactivity (HIPAA automatic logoff).` };
    }
    const nowIso = new Date().toISOString();
    const iatIso = new Date(Number(sealed.iat) || Date.now()).toISOString();
    const expIso = new Date(parsed.exp).toISOString();
    try {
      run(
        'INSERT INTO user_sessions(jti,user_id,clinic_id,created_at,last_activity_at,expires_at,revoked_at,ip_address,user_agent) VALUES(?,?,?,?,?,?,?,?,?)',
        parsed.jti, parsed.uid, sealed.role === 'SUPER_ADMIN' ? 0 : (Number(sealed.cid) || 1),
        iatIso, nowIso, expIso, '',
        (ctx && ctx.ip) ? String(ctx.ip) : '',
        (ctx && ctx.userAgent) ? String(ctx.userAgent).slice(0, 180) : ''
      );
    } catch (e) {}
    return { valid: true, uid: parsed.uid, jti: parsed.jti, exp: parsed.exp, sealed, rehydrated: true, needsCookieRefresh: true };
  }
  if (row.revoked_at) {
    return { valid: false, uid: null, jti: parsed.jti, code: 'SESSION_REVOKED', reason: 'Your session was signed out or revoked by your clinic administrator.' };
  }
  const rowLastActMs = row.last_activity_at ? new Date(row.last_activity_at).getTime() : Date.now();
  const sealedLastActMs = sealed ? Number(sealed.act || 0) : 0;
  const effectiveLastActMs = Math.max(rowLastActMs, sealedLastActMs);
  if (Date.now() - effectiveLastActMs > HIPAA_IDLE_TIMEOUT_MS) {
    try { run('UPDATE user_sessions SET revoked_at=? WHERE jti=?', new Date().toISOString(), parsed.jti); } catch (e) {}
    return { valid: false, uid: null, jti: parsed.jti, code: 'IDLE_TIMEOUT', reason: `Session locked after ${HIPAA_IDLE_TIMEOUT_MIN} minutes of inactivity (HIPAA automatic logoff).` };
  }
  if (Date.now() - rowLastActMs > 15000) {
    try { run('UPDATE user_sessions SET last_activity_at=? WHERE jti=?', new Date().toISOString(), parsed.jti); } catch (e) {}
  }
  const needsCookieRefresh = Boolean(
    ALLOW_STATELESS_SESSION_CARRYOVER &&
    (!sealed || (Date.now() - sealedLastActMs >= 30000))
  );
  return { valid: true, uid: parsed.uid, jti: parsed.jti, exp: parsed.exp, sealed, needsCookieRefresh };
}
const consumedMfaChallenges = new Map();
function pruneConsumedMfaChallenges() {
  const now = Date.now();
  for (const [k, exp] of consumedMfaChallenges.entries()) {
    if (exp < now) consumedMfaChallenges.delete(k);
  }
}
const makeMfaChallengeToken = (uid, purpose = 'mfa') => {
  const cid = crypto.randomBytes(8).toString('hex');
  const exp = Date.now() + 5 * 60000;
  const p = `${purpose}.${uid}.${exp}.${cid}`;
  return `${p}.${sign(p)}`;
};
const parseMfaChallengeToken = (tok, purpose) => {
  const parts = String(tok || '').split('.');
  if (parts.length !== 5 || parts[0] !== purpose) return null;
  const [, uid, exp, cid, sig] = parts;
  if (!uid || !exp || !cid || !sig) return null;
  if (!MFA.timingSafeEqualStr(sign(`${purpose}.${uid}.${exp}.${cid}`), sig) || Date.now() > +exp) return null;
  if (DB_ENGINE === 'postgres' ? get('SELECT cid FROM mfa_consumed_challenges WHERE cid=?', cid) : consumedMfaChallenges.has(cid)) return null;
  return { uid: +uid, exp: +exp, cid };
};
const readMfaChallengeToken = (tok, purpose) => {
  const parsed = parseMfaChallengeToken(tok, purpose);
  return parsed ? parsed.uid : null;
};
const consumeMfaChallengeToken = (tok, purpose) => {
  const parsed = parseMfaChallengeToken(tok, purpose);
  if (!parsed) return false;
  if (DB_ENGINE === 'postgres') {
    return Boolean(get(
      'INSERT INTO mfa_consumed_challenges(cid,expires_at) VALUES(?,?) ON CONFLICT (cid) DO NOTHING RETURNING cid',
      parsed.cid, parsed.exp
    ));
  }
  if (consumedMfaChallenges.size > 2000) pruneConsumedMfaChallenges();
  consumedMfaChallenges.set(parsed.cid, parsed.exp);
  return true;
};

// HMAC-signed Demo Sandbox Vault helpers (prevents forged _clientVault / vaultUser injection on Vercel demo containers)
function canonicalVaultSignInput(snapshot) {
  return JSON.stringify({
    tables: snapshot && snapshot.tables ? snapshot.tables : {},
    autoIds: snapshot && snapshot.autoIds ? snapshot.autoIds : {},
    deletedIds: snapshot && snapshot.deletedIds ? snapshot.deletedIds : {}
  });
}
function signVaultPayload(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.tables) return snapshot;
  const copy = { ...snapshot };
  delete copy._vaultHmac;
  copy._vaultHmac = sign('EBA-VAULT-V1:' + canonicalVaultSignInput(copy));
  return copy;
}
function verifyVaultPayload(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.tables || typeof snapshot._vaultHmac !== 'string') return false;
  const expected = sign('EBA-VAULT-V1:' + canonicalVaultSignInput(snapshot));
  return MFA.timingSafeEqualStr(expected, snapshot._vaultHmac);
}
function signVaultUser(vu) {
  if (!vu || typeof vu !== 'object') return null;
  const base = {
    id: Number(vu.id) || 0,
    name: String(vu.name || ''),
    email: String(vu.email || '').toLowerCase(),
    pw: String(vu.pw || ''),
    role: String(vu.role || 'BCBA').toUpperCase(),
    clinic_id: Number(vu.clinic_id) || 1,
    firebase_uid: String(vu.firebase_uid || ''),
    created_at: String(vu.created_at || '')
  };
  return { ...base, _vaultUserHmac: sign('EBA-VUSER-V1:' + JSON.stringify(base)) };
}
function verifyVaultUser(vu) {
  if (!vu || typeof vu !== 'object' || typeof vu._vaultUserHmac !== 'string') return false;
  const base = {
    id: Number(vu.id) || 0,
    name: String(vu.name || ''),
    email: String(vu.email || '').toLowerCase(),
    pw: String(vu.pw || ''),
    role: String(vu.role || 'BCBA').toUpperCase(),
    clinic_id: Number(vu.clinic_id) || 1,
    firebase_uid: String(vu.firebase_uid || ''),
    created_at: String(vu.created_at || '')
  };
  return MFA.timingSafeEqualStr(sign('EBA-VUSER-V1:' + JSON.stringify(base)), vu._vaultUserHmac);
}

// Cryptographic Software License Key Engine (HMAC-SHA256 with unique per-clinic nonce)
const makeLicenseKey = ({ tier = 'growth', maxClients = 40, maxSeats = 20, expiresAt = '2027-10-31', nonce = '' } = {}) => {
  const tCode = String(tier || 'growth').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 8) || 'GROWTH';
  const expClean = String(expiresAt || '2027-10-31').slice(0, 10).replace(/-/g, '');
  const uniq = String(nonce || crypto.randomBytes(2).toString('hex')).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
  const payload = `${tCode}-${Number(maxClients) || 40}C${Number(maxSeats) || 20}S-${expClean}-${uniq}`;
  const sig = sign(`EBA-LIC:${payload}`).slice(0, 12).toUpperCase();
  return `EBA-LIC-${payload}-${sig}`;
};
const verifyLicenseKey = (key) => {
  const m = /^EBA-LIC-([A-Z]+)-(\d+)C(\d+)S-(\d{8})(?:-([A-Z0-9]{4,8}))?-([A-F0-9]{12})$/.exec(String(key || '').trim());
  if (!m) return { valid: false, expired: true, reason: 'Invalid cryptographic license key format' };
  const [, tCode, mc, ms, expClean, uniq, sig] = m;
  const payload = uniq
    ? `${tCode}-${mc}C${ms}S-${expClean}-${uniq}`
    : `${tCode}-${mc}C${ms}S-${expClean}`;
  const expectedSig = sign(`EBA-LIC:${payload}`).slice(0, 12).toUpperCase();
  if (!MFA.timingSafeEqualStr(sig, expectedSig)) return { valid: false, expired: true, reason: 'Cryptographic HMAC-SHA256 signature mismatch' };
  const expIso = `${expClean.slice(0, 4)}-${expClean.slice(4, 6)}-${expClean.slice(6, 8)}`;
  const expired = new Date(expIso + 'T23:59:59Z').getTime() < Date.now();
  return {
    valid: true,
    expired,
    tierCode: tCode.toLowerCase(),
    maxClients: Number(mc),
    maxSeats: Number(ms),
    expiresAt: expIso
  };
};
function getPrimaryLicense() {
  return get('SELECT * FROM clinic_licenses WHERE is_primary=1') || get('SELECT * FROM clinic_licenses ORDER BY id DESC LIMIT 1');
}
function isLicenseLockedOut(lic) {
  if (!lic) return false;
  if (lic.status === 'expired' || lic.status === 'suspended' || lic.status === 'locked') return true;
  const v = verifyLicenseKey(lic.license_key);
  if (!v.valid || v.expired) return true;
  if (lic.expires_at && new Date(String(lic.expires_at).slice(0, 10) + 'T23:59:59Z').getTime() < Date.now()) return true;
  return false;
}

function seed() {
  const bcba = run('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Dr. Dana Rivera, BCBA', 'bcba@eba.test', hash('password'), 'BCBA').lastInsertRowid;
  const owner = run('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Sarah Jenkins', 'owner@eba.test', hash('password'), 'OWNER').lastInsertRowid;
  const admin = run('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Marcus Vance', 'admin@eba.test', hash('password'), 'ADMIN').lastInsertRowid;
  const rbt = run('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Sam Lee, RBT', 'rbt@eba.test', hash('password'), 'RBT').lastInsertRowid;
  const rbt2 = run('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Jo Park, RBT', 'rbt2@eba.test', hash('password'), 'RBT').lastInsertRowid;
  const par = run('INSERT INTO users(name,email,pw,role) VALUES(?,?,?,?)', 'Mrs. Carter (Eleanor\'s parent)', 'parent@eba.test', hash('password'), 'PARENT').lastInsertRowid;
  const el = run('INSERT INTO clients(name,dob,diagnosis,guardian,school,emergency,insurance,reinforcers,sensory,triggers,communication,crisis_plan,address,meeting_point,parent_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    'Eleanor', '2018-03-12', 'Autism Spectrum Disorder', 'Mrs. Carter', 'Maple Elementary', 'Grandma – 555-0101', 'Sample Insurance #A123',
    'LEGO, stickers, tablet time', 'Dislikes loud noises, seeks soft textures', 'Transitions, peers touching her creations',
    'Verbal (full sentences, needs 5s processing time)',
    '1. Provide visual countdown card\n2. Escort to calm sensory corner\n3. Do not block items or use physical restraint\n4. Re-introduce task using First/Then board',
    '412 Maple Grove Ave, Springfield, IL 62704',
    'Check in at front porch or Maple Elementary Main Office (Room 104)',
    par).lastInsertRowid;
  const le = run('INSERT INTO clients(name,dob,diagnosis,guardian,school,emergency,insurance,reinforcers,sensory,triggers,communication,crisis_plan,address,meeting_point) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    'Leon', '2017-08-02', 'Autism Spectrum Disorder', 'Mr. Okafor', 'Home program', 'Aunt – 555-0102', 'Sample Insurance #B456',
    'Trains, bubbles, spin toys', 'Seeks deep pressure, vestibular movement', 'Denied access to preferred items',
    'PECS Phase III & 2-word vocal requests ("train please")',
    '1. Offer deep pressure pillow\n2. Provide choice of 2 alternative preferred toys\n3. Maintain neutral facial tone',
    '885 Cedar Creek Dr, Apt 2B, Springfield, IL 62704',
    'Park in visitor lot B; ring buzzer #204 and meet Mr. Okafor at side entryway'
    ).lastInsertRowid;
  run('INSERT INTO assignments VALUES(?,?)', el, rbt); run('INSERT INTO assignments VALUES(?,?)', le, rbt); run('INSERT INTO assignments VALUES(?,?)', le, rbt2);
  const g1 = run('INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions) VALUES(?,?,?,?,?,?,?,?)', el, 'Following teacher directions', 32, 80, 'Listener Responding / Receptive', 'Least-to-Most', 'independent_only', 3).lastInsertRowid;
  const g2 = run('INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions) VALUES(?,?,?,?,?,?,?,?)', el, 'Waiting for a turn', 20, 80, 'Social / Peer Play', 'Most-to-Least', 'independent_only', 3).lastInsertRowid;
  const g3 = run('INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions) VALUES(?,?,?,?,?,?,?,?)', el, 'Requesting sensory break ("Break please")', 15, 80, 'Replacement Behavior (FCT)', 'Time Delay', 'independent_only', 3).lastInsertRowid;
  const gLe1 = run('INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions) VALUES(?,?,?,?,?,?,?,?)', le, 'Asking for help', 10, 70, 'Communication / Manding', 'Least-to-Most', 'independent_only', 3).lastInsertRowid;
  run('INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions) VALUES(?,?,?,?,?,?,?,?)', le, 'Transitioning from train table with visual timer', 20, 80, 'Executive Functioning / Transitions', 'Least-to-Most', 'independent_only', 3);

  run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,?)', el, '97153', 480, 440);
  run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,?)', el, '97155', 40, 12);
  run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,?)', le, '97153', 400, 120);
  // appointments today & sequential inter-client pair tomorrow
  const day = getLocalDate();
  const tmrDate = new Date(Date.now() + 86400e3);
  const tomorrow = getLocalDate(tmrDate);
  const mkOn = (dateIso, cid, uid, s, e, role, setting, address = '', locationDetail = '', meetingPoint = '', sup = null) =>
    run('INSERT INTO appointments(client_id,user_id,start,end,role,setting,bcba_id,bcba_attending,bcba_attend_start,bcba_attend_end,bcba_attend_mode,bcba_attend_note,bcba_confirmed_at,address,location_detail,meeting_point) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      cid, uid, `${dateIso}T${s}`, `${dateIso}T${e}`, role, setting,
      sup ? sup.bcba_id : null,
      sup ? 1 : 0,
      sup ? (sup.start || s) : '',
      sup ? (sup.end || e) : '',
      sup ? (sup.mode || 'In-Person') : 'In-Person',
      sup ? (sup.note || '') : '',
      sup ? new Date().toISOString() : '',
      address, locationDetail, meetingPoint);
  const mk = (cid, uid, s, e, role, setting, address = '', locationDetail = '', meetingPoint = '', sup = null) =>
    mkOn(day, cid, uid, s, e, role, setting, address, locationDetail, meetingPoint, sup);
  mk(el, rbt, '09:00', '12:00', 'RBT', 'School', '750 Maple Elementary Way, Springfield, IL 62704', 'Maple Elementary — Room 104', 'Sign in at Main Office; aide escorts from Room 104', {
    bcba_id: bcba,
    start: '09:30',
    end: '11:00',
    mode: 'In-Person',
    note: 'Observing FCT break-card transition & running IOA'
  });
  mk(le, rbt, '15:00', '17:00', 'RBT', 'Home', '885 Cedar Creek Dr, Apt 2B, Springfield, IL 62704', 'Okafor Residence — Playroom', 'Park in visitor lot B; ring buzzer #204 and meet Mr. Okafor at side entryway');
  mk(el, bcba, '17:00', '18:00', 'BCBA', 'Home', '412 Maple Grove Ave, Springfield, IL 62704', 'Carter Residence', 'Ring front doorbell; meet Mrs. Carter in living room');
  // Tomorrow: sequential inter-client sessions (30m transit gap -> auto-compensated sequential drive)
  mkOn(tomorrow, el, rbt, '09:00', '11:30', 'RBT', 'School', '750 Maple Elementary Way, Springfield, IL 62704', 'Maple Elementary — Room 104', 'Sign in at Main Office; aide escorts from Room 104');
  mkOn(tomorrow, le, rbt, '12:00', '14:00', 'RBT', 'Home', '885 Cedar Creek Dr, Apt 2B, Springfield, IL 62704', 'Okafor Residence — Playroom', 'Park in visitor lot B; ring buzzer #204 and meet Mr. Okafor at side entryway');

  // Past sessions for Eleanor showing Mastery on g1 (≥80% x 3), Plateau/Stall on g2 (~20% x 3), and Improving trend on g3
  const g1Mixes = [
    [['I', 5], ['V', 1]],              // 83% Independent (5/6)
    [['I', 6], ['G', 1]],              // 86% Independent (6/7)
    [['I', 9], ['V', 1]]               // 90% Independent (9/10) -> Mastery Criteria Met!
  ];
  const g2Mixes = [
    [['I', 1], ['V', 2], ['P', 2]],    // 20% Independent (1/5)
    [['I', 1], ['G', 2], ['P', 2]],    // 20% Independent (1/5)
    [['I', 1], ['V', 2], ['M', 1], ['P', 1]] // 20% Independent (1/5) -> Target Stalled!
  ];
  const g3Mixes = [
    [['I', 2], ['V', 2], ['G', 1]],    // 40% Independent (2/5)
    [['I', 3], ['V', 1], ['G', 1]],    // 60% Independent (3/5)
    [['I', 6], ['G', 2]]               // 75% Independent (6/8) -> Improving!
  ];
  for (let i = 0; i < 3; i++) {
    const t = new Date(Date.now() - (4 - i) * 86400000).toISOString();
    const noteText = `Session Note — Eleanor\nDate: ${t.slice(0, 10)}\nDuration: 180 minutes (12 billable 15-min units)\nStaff: Sam Lee, RBT\n\nObjectives worked on:\n• Following teacher directions: ${[83, 86, 90][i]}% independent (target 80%).\n• Waiting for a turn: 20% independent (target 80%).\n• Requesting sensory break ("Break please"): ${[40, 60, 75][i]}% independent (target 80%).\n\nReinforcers used: LEGO, stickers, tablet time.\nClinical summary: Client engaged well with visual First/Then schedule.`;
    const sid = run('INSERT INTO sessions(client_id,user_id,start,end,units,note,note_status,submitted_by,rbt_signed_at,signed_by,bcba_signed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      el, rbt, t, t, 12, noteText, 'signed', 'Sam Lee, RBT', t, 'Dr. Dana Rivera, BCBA', t).lastInsertRowid;
    const insertMix = (gid, mix) => {
      mix.map(([l, n]) => Array(n).fill(l)).flat().forEach((l) => run('INSERT INTO trials(session_id,goal_id,level,ts,user_id) VALUES(?,?,?,?,?)', sid, gid, l, t, rbt));
    };
    insertMix(g1, g1Mixes[i]);
    insertMix(g2, g2Mixes[i]);
    insertMix(g3, g3Mixes[i]);
  }

  // 1 Session in pending_approval status so BCBA Dual-Sign Queue is active immediately in demo
  const tYest = new Date(Date.now() - 86400000).toISOString();
  const pendingNote = `Session Note — Leon\nDate: ${tYest.slice(0, 10)}\nDuration: 120 minutes (8 billable 15-min units)\nStaff: Sam Lee, RBT\n\nObjectives worked on:\n• Asking for help: 5 trials — 60% independent (3/5), 40% verbal prompt (2/5), 0% physical prompt, 0% non-compliant (target 70%).\n\nBehavior Reduction & ABC Data:\n• [Tangible] Antecedent: Denied immediate access to tablet → Behavior: Crying → Consequence: Prompted PECS card for alternate activity (trains)\n\nReinforcers used: Trains, bubbles, spin toys.\nClinical summary: Client practiced PECS Phase III exchanges during natural environment play. Ready for BCBA co-signature.`;
  const sidLeon = run('INSERT INTO sessions(client_id,user_id,start,end,units,note,note_status,submitted_by,rbt_signed_at) VALUES(?,?,?,?,?,?,?,?,?)',
    le, rbt, tYest, tYest, 8, pendingNote, 'pending_approval', 'Sam Lee, RBT', tYest).lastInsertRowid;
  [['I', 3], ['V', 2]].map(([l, n]) => Array(n).fill(l)).flat().forEach((l) => run('INSERT INTO trials(session_id,goal_id,level,ts,user_id) VALUES(?,?,?,?,?)', sidLeon, gLe1, l, tYest, rbt));

  // Pre-seed Approved BIP for Eleanor so Client 360 & In-Session Emergency BIP Drawer are live immediately
  const bipData = G.generatePlan({ child: 'Eleanor', behavior: 'Screaming', antecedents: ['Transition from preferred activity', 'Peer proximity / space'], reinforcers: ['LEGO', 'stickers', 'tablet time'] });
  run('INSERT INTO plans(client_id,behavior,data,status,approved_by) VALUES(?,?,?,?,?)',
    el, 'Screaming', JSON.stringify(bipData), 'approved', 'Dr. Dana Rivera, BCBA');

  // Pre-seed 1 Shared Support Story (with Clinic + Home generalization read logs), 1 Shared Applause Strength Story (Carol Gray Criterion 2), + 1 Draft Story (BCBA clinical guardrail)
  const storySharedInput = {
    child: 'Eleanor',
    situation: 'Sharing the LEGO Table at School',
    challenge: 'Peers reaching near my LEGO castle',
    goal: 'Use my "My Space Please" card and take a deep breath',
    interest: 'LEGO castles',
    visual_style: 'illustrated',
    story_intent: 'support',
    perspective: 'first',
    reading_level: 'emerging',
    communication: 'Verbal (full sentences, needs 5s processing time)',
    sensory: 'Dislikes loud noises, seeks soft textures',
    replacement_phrase: 'Can I have space, please?',
    setting: 'Maple Elementary'
  };
  const storySharedContent = G.generateStory(storySharedInput);
  const seedReadLogs = [
    { id: 'rl_seed_1', ts: new Date(Date.now() - 2 * 86400000).toISOString(), reader_name: 'Sam Lee, RBT', reader_role: 'RBT', setting: 'School', comprehension_pct: 100, receptivity: 'Engaged', notes: 'Primed 5 min before LEGO center; Eleanor independently pointed to calm breath scene.' },
    { id: 'rl_seed_2', ts: new Date(Date.now() - 86400000).toISOString(), reader_name: 'Mrs. Carter', reader_role: 'PARENT', setting: 'Home', comprehension_pct: 100, receptivity: 'Engaged', notes: 'Read together after dinner with Read Aloud on tablet; loved the LEGO castle drawing.' }
  ];
  run('INSERT INTO stories(client_id,inputs,content,status,approved_by,token,read_logs) VALUES(?,?,?,?,?,?,?)',
    el, JSON.stringify(storySharedInput), JSON.stringify(storySharedContent), 'shared', 'Dr. Dana Rivera, BCBA', 'demo-story-eleanor-lego', JSON.stringify(seedReadLogs));

  const storyApplauseInput = {
    child: 'Eleanor',
    situation: 'Using My Calm Break Words at Circle Time',
    challenge: '',
    goal: 'Ask for a calm sensory break when the room gets busy',
    interest: 'LEGO builders',
    visual_style: 'illustrated',
    story_intent: 'applause',
    perspective: 'first',
    reading_level: 'emerging',
    communication: 'Verbal (full sentences, needs 5s processing time)',
    sensory: 'Dislikes loud noises, seeks soft textures',
    replacement_phrase: 'Break please',
    setting: 'Maple Elementary'
  };
  const storyApplauseContent = G.generateStory(storyApplauseInput);
  const seedApplauseLogs = [
    { id: 'rl_seed_3', ts: new Date(Date.now() - 3600000 * 14).toISOString(), reader_name: 'Dr. Dana Rivera, BCBA', reader_role: 'BCBA', setting: 'Clinic', comprehension_pct: 100, receptivity: 'Engaged', notes: 'Celebrated 3 consecutive calm break requests this week.' }
  ];
  run('INSERT INTO stories(client_id,inputs,content,status,approved_by,token,read_logs) VALUES(?,?,?,?,?,?,?)',
    el, JSON.stringify(storyApplauseInput), JSON.stringify(storyApplauseContent), 'shared', 'Dr. Dana Rivera, BCBA', 'demo-story-eleanor-strengths', JSON.stringify(seedApplauseLogs));

  const storyDraftInput = {
    child: 'Eleanor',
    situation: 'practicing a school fire drill',
    challenge: 'Loud sudden alarm noise in the hallway',
    goal: 'Put on my comfort headphones and walk calmly with my teacher',
    interest: 'Space rockets',
    visual_style: 'calm_pastel',
    story_intent: 'support',
    perspective: 'first',
    reading_level: 'emerging',
    communication: 'Verbal (full sentences, needs 5s processing time)',
    sensory: 'Dislikes loud noises, seeks soft textures',
    replacement_phrase: 'Headphones please',
    setting: 'Maple Elementary'
  };
  const storyDraftContent = G.generateStory(storyDraftInput);
  run('INSERT INTO stories(client_id,inputs,content,status) VALUES(?,?,?,?)',
    el, JSON.stringify(storyDraftInput), JSON.stringify(storyDraftContent), 'draft');

  // Seed ABC data across 5 observation days (Baseline Days 5-4 -> BIP/FCT Intervention Days 3-1) with 11:00 AM peak cluster
  const mkTime = (daysAgo, hhmm) => {
    const d = new Date(Date.now() - daysAgo * 86400000);
    const [hh, mm] = hhmm.split(':');
    d.setHours(+hh, +mm, 0, 0);
    return d.toISOString();
  };
  // Day 5 (Baseline Phase — 4 episodes)
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(5, '09:10'), 'Transition from morning free play to circle time', 'Screaming', 'Offered visual countdown & First/Then board', 'Escape', 'Baseline observation prior to visual countdown schedule', 'School', 'Morning Circle Transition', 'RBT, Classroom Teacher, 4 Peers', 'Moderate', 95);
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(5, '11:05'), 'Pre-lunch clean-up transition from LEGO center', 'Screaming', 'Prompted 2-minute sand timer & "save build" shelf', 'Escape', 'High intensity vocal protest when asked to clean up LEGO bricks', 'School', 'Pre-Lunch Clean-Up', 'RBT, Peer', 'Severe', 140);
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(5, '11:40'), 'Peer reached for LEGO creation before lunch', 'Screaming', 'Prompted "My turn" replacement communication card', 'Tangible', 'Required gestural prompt to hand FCT card to peer', 'School', 'LEGO Center Free Play', 'RBT, 2 Peers', 'Moderate', 60);
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(5, '14:10'), 'Presented multi-step tabletop sorting worksheet', 'Task refusal', 'Offered First/Then token board & task modification', 'Escape', 'Completed 3 tokens after demand was chunked', 'School', 'DTT Tabletop Block', 'RBT', 'Mild', 45);
  // Day 4 (Baseline Phase — 3 episodes)
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(4, '09:25'), 'Transition from morning free play to circle time', 'Screaming', 'Offered visual countdown & First/Then board', 'Escape', 'Settled within 90 seconds after reviewing visual schedule', 'School', 'Morning Circle Transition', 'RBT, Teacher', 'Moderate', 90);
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(4, '11:15'), 'Pre-lunch clean-up transition from LEGO center', 'Screaming', 'Prompted 2-minute sand timer & "save build" shelf', 'Escape', 'Used save-build tray with verbal reminder', 'School', 'Pre-Lunch Clean-Up', 'RBT, Peer', 'Moderate', 65);
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(4, '13:30'), 'Therapist conversing with classroom teacher', 'Crying', 'Prompted "Excuse me" tap card for attention', 'Attention', 'Used tap card and received immediate praise', 'School', 'Classroom Consultation', 'RBT, Teacher', 'Mild', 35);
  // Day 3 (BIP / FCT Intervention Phase — 2 episodes)
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(3, '09:15'), 'Transition from morning free play to circle time', 'Screaming', 'Offered visual countdown & First/Then board', 'Escape', 'De-escalated in 2 mins after seeing visual schedule', 'School', 'Morning Circle Transition', 'RBT, Teacher', 'Mild', 40);
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 1, rbt, mkTime(3, '11:10'), 'Pre-lunch clean-up transition from LEGO center', 'Screaming', 'Prompted 2-minute sand timer & "save build" shelf', 'Escape', 'Placed LEGO build on safe shelf and washed hands', 'School', 'Pre-Lunch Clean-Up', 'RBT, Peer', 'Mild', 30);
  // Day 2 (BIP / FCT Intervention Phase — 1 episode)
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 2, rbt, mkTime(2, '11:25'), 'Peer reached for LEGO creation before lunch', 'Screaming', 'Prompted "My turn" replacement communication card', 'Tangible', 'Independent vocal follow-up after card prompt', 'School', 'LEGO Center Free Play', 'RBT, Peer', 'Mild', 25);
  // Day 1 (BIP / FCT Intervention Phase — 1 episode)
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    el, 3, rbt, mkTime(1, '11:45'), 'Loud cafeteria line transition before lunch', 'Task refusal', 'Offered noise-reducing headphones & sensory squeeze', 'Sensory', 'Entered cafeteria calmly with headphones on', 'School', 'Cafeteria Transition', 'RBT, Peers', 'Mild', 20);
  // Leon ABC log
  run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    le, sidLeon, rbt, mkTime(1, '15:30'), 'Denied immediate access to tablet', 'Crying', 'Prompted PECS card for alternate activity (trains)', 'Tangible', 'Redirected successfully to wooden train set', 'Home', 'Living Room Play', 'RBT, Parent', 'Moderate', 45);

  // Seed supervision logs so BACB 5% compliance is healthy (≥5%)
  const tRecent = new Date().toISOString();
  run('INSERT INTO supervision_logs(client_id,bcba_id,rbt_id,session_id,ts,minutes,type,notes) VALUES(?,?,?,?,?,?,?,?)',
    el, bcba, rbt, 1, tRecent, 60, 'Direct Observation', 'Observed DTT trials on turn-taking and FCT replacement cards. RBT demonstrated 95% procedural fidelity.');

  seedClinicalModules(el, le, bcba, rbt);
}

function buildInitialBehaviorHistory(bpObj, authorName = 'Dr. Dana Rivera, BCBA') {
  const ts = bpObj.updated_at || new Date(Date.now() - 5 * 86400000).toISOString();
  const def = bpObj.definition || bpObj.operational_definition || '';
  return [{
    version: 1,
    ts,
    modified_by: authorName,
    modified_by_role: 'BCBA',
    change_summary: 'Initial target behavior operational definition, measurement method, and clinical reduction/acquisition goals established.',
    previous_definition: '',
    updated_definition: def,
    previous_measurement_type: '',
    updated_measurement_type: bpObj.measurement_type || 'frequency',
    changes: [
      { field: 'definition', label: 'Operational Definition', previous: 'None (New Behavior)', updated: def },
      { field: 'measurement_type', label: 'Measurement Method', previous: 'None', updated: bpObj.measurement_type || 'frequency' }
    ]
  }];
}

function buildDefaultScreamMultiMethods() {
  return [
    {
      id: 'mm_1_frequency',
      method: 'frequency',
      label: 'Frequency / Event Recording',
      dimension: 'count_rate',
      baseline_value: 4.2,
      baseline_unit: 'episodes per hour',
      baseline_observation_period: 'Across 3 baseline observation sessions (180 mins total)',
      target_value: 0.5,
      target_criterion: '≤ 0.5 episodes per hour',
      target_unit: 'episodes per hour',
      mastery_criterion: '≤ 0.5 episodes per hour across 3 consecutive sessions across 2 settings',
      mastery_timeframe: 'Across 3 consecutive sessions across 2 settings',
      data_entry_format: '+1 Event Tally Counter',
      graph_type: 'Frequency / Rate per Hour Line Graph',
      clinical_note: ''
    },
    {
      id: 'mm_2_duration',
      method: 'duration',
      label: 'Duration Recording',
      dimension: 'time_duration',
      baseline_value: 8,
      baseline_unit: 'minutes per episode',
      baseline_observation_period: 'Across 3 baseline observation sessions (12 episodes)',
      target_value: 1,
      target_criterion: '≤ 1 minute per episode',
      target_unit: 'minutes per episode',
      mastery_criterion: '≤ 1 minute per episode across 3 consecutive sessions',
      mastery_timeframe: 'Across 3 consecutive sessions',
      data_entry_format: 'Start / Stop Episode Duration Timer',
      graph_type: 'Duration per Episode Line Graph',
      clinical_note: ''
    },
    {
      id: 'mm_3_intensity',
      method: 'intensity',
      label: 'Intensity (if used)',
      dimension: 'ordinal_scale',
      baseline_value: 'Moderate',
      baseline_unit: 'defined intensity scale',
      baseline_observation_period: 'Across 3 baseline observation sessions',
      target_value: 'Mild or None',
      target_criterion: '0 Severe episodes and ≤ Mild intensity',
      target_unit: 'defined intensity scale',
      mastery_criterion: '0 Severe or Moderate episodes across 3 consecutive sessions',
      mastery_timeframe: 'Across 3 consecutive sessions',
      data_entry_format: 'Observable Anchor Rating (Mild / Moderate / Severe)',
      graph_type: 'Intensity Distribution Bar Chart',
      clinical_note: 'Intensity can be recorded as a separate rating when clinically appropriate; it is not a substitute for a direct measurement dimension.'
    }
  ];
}

function seedClinicalModules(el, le, bcba = 1, rbt = 2) {
  if (!get('SELECT COUNT(*) c FROM behavior_programs WHERE client_id=?', el).c) {
    const seedTs = new Date(Date.now() - 5 * 86400000).toISOString();
    const bp1Def = 'Any vocalization above conversational volume lasting ≥ 3 seconds, excluding appropriate cheering during play.';
    const bp1Methods = buildDefaultScreamMultiMethods();
    const bp1Hist = JSON.stringify(buildInitialBehaviorHistory({ definition: bp1Def, measurement_type: 'frequency', updated_at: seedTs }));
    const bp1 = run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,measurement_methods_json,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el,
      'Screaming / Vocal Protest',
      bp1Def,
      'frequency',
      'Escape',
      'Mild: Whining <15s; Moderate: Loud screaming 15s–2m; Severe: Screaming >2m with ear-covering',
      'Begins immediately when vocalization exceeds conversational volume for ≥ 3 consecutive seconds.',
      'Ends after 5 consecutive seconds of calm vocal tone or silence.',
      'High-pitched yelling when presented with clean-up cue; screaming "NO!" while covering ears during transitions.',
      'Laughing or cheering loudly during gross-motor tag or sensory gym play; crying due to physical injury.',
      '4.2 episodes/hr across 3 baseline observation sessions',
      4.2,
      0.5,
      'Decrease screaming / vocal protest from 4.2/hr baseline to ≤ 0.5/hr across settings.',
      'Independently exchange "Break Please" or "2 More Minutes" FCT card on ≥ 85% of transition opportunities.',
      '≤ 0.5 episodes/hr across 3 consecutive sessions across 2 settings with 0 severe episodes',
      JSON.stringify(bp1Methods),
      1,
      bp1Hist,
      seedTs,
      'Dr. Dana Rivera, BCBA',
      'active'
    ).lastInsertRowid;

    const bp2Def = 'Sliding off chair, turning body >90° away from materials, or pushing instructional stimuli >12 inches away within 5 seconds of SD.';
    const bp2Hist = JSON.stringify(buildInitialBehaviorHistory({ definition: bp2Def, measurement_type: 'partial_interval', updated_at: seedTs }));
    const bp2 = run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el,
      'Task Refusal / Leaving Tabletop',
      bp2Def,
      'partial_interval',
      'Escape',
      'Mild: Verbal "no" or turning head; Moderate: Pushing materials away; Severe: Elopement >3 ft from table',
      'Begins when client slides hips off seat, turns torso >90° away, or sweeps materials >12 in away within 5s of task presentation.',
      'Ends when client is seated upright facing materials and complies with a 1-step receptive direction for 10 seconds.',
      'Pushing flashcards onto floor when asked to match; sliding under table when worksheet is presented.',
      'Standing up to retrieve a dropped pencil; walking to visual schedule when prompted by RBT.',
      '40% of 15-min partial intervals (4/10 intervals)',
      40,
      10,
      'Decrease task refusal to ≤ 10% of 15-minute partial intervals during tabletop instruction.',
      'Use "Help Please" or "First/Then" choice board independently on ≥ 80% of difficult task presentations.',
      '≤ 10% of intervals across 4 consecutive sessions',
      1,
      bp2Hist,
      seedTs,
      'Dr. Dana Rivera, BCBA',
      'active'
    ).lastInsertRowid;

    const bpElLeaveDef = 'Leaving the designated instructional area (> 3 feet from assigned seat or activity mat) without prior request or adult permission.';
    const bpElLeaveHist = JSON.stringify(buildInitialBehaviorHistory({ definition: bpElLeaveDef, measurement_type: 'duration', updated_at: seedTs }));
    run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el,
      'Leaving designated area',
      bpElLeaveDef,
      'duration',
      'Escape',
      'Mild: Stepping 3–5 ft away; Moderate: Walking across classroom; Severe: Attempting to exit classroom door',
      'Begins when both feet cross > 3 feet beyond the designated tabletop or activity area boundary without permission.',
      'Ends when client returns within 3 feet of designated instructional area for 10 consecutive seconds.',
      'Walking away from desk to window when presented with sorting task; running to beanbag without asking for a break.',
      'Walking to bathroom or sensory corner after exchanging "Break Please" card.',
      'Avg 65s per episode across 3 baseline sessions',
      65,
      10,
      'Reduce average duration of leaving designated area from 65s to ≤ 10s per episode.',
      'Exchange "Break Please" card and wait for RBT acknowledgment before leaving seat on ≥ 85% of opportunities.',
      '≤ 10s average duration across 3 consecutive sessions',
      1,
      bpElLeaveHist,
      seedTs,
      'Dr. Dana Rivera, BCBA',
      'active'
    );

    const bpLeScreamDef = 'Any vocalization above conversational volume lasting ≥ 3 seconds following task demand or transition cue.';
    const bpLeScreamHist = JSON.stringify(buildInitialBehaviorHistory({ definition: bpLeScreamDef, measurement_type: 'frequency', updated_at: seedTs }));
    run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le,
      'Screaming / vocal protest',
      bpLeScreamDef,
      'frequency',
      'Escape',
      'Mild: Loud whining <10s; Moderate: Screaming 10s–1m; Severe: Screaming >1m',
      'Begins when vocalization exceeds conversational volume for ≥ 3 seconds.',
      'Ends after 5 consecutive seconds of calm vocal volume.',
      'Yelling when visual timer signals end of train play.',
      'Vocalizing excitedly while pushing toy train on tracks.',
      '3.0 episodes/hr across baseline sessions',
      3.0,
      0.5,
      'Decrease screaming / vocal protest to ≤ 0.5 episodes/hr.',
      'Exchange PECS "Wait" or "Break" card independently on ≥ 80% of transitions.',
      '≤ 0.5 episodes/hr across 3 consecutive sessions',
      1,
      bpLeScreamHist,
      seedTs,
      'Dr. Dana Rivera, BCBA',
      'active'
    );

    const bpLeLeaveDef = 'Leaving the designated play or table work area (> 3 feet) without adult permission during structured activities.';
    const bpLeLeaveHist = JSON.stringify(buildInitialBehaviorHistory({ definition: bpLeLeaveDef, measurement_type: 'duration', updated_at: seedTs }));
    run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le,
      'Leaving designated area',
      bpLeLeaveDef,
      'duration',
      'Escape',
      'Mild: Walking to couch; Moderate: Leaving room; Severe: Bolting toward hallway',
      'Begins when learner moves > 3 feet away from designated instructional area without permission.',
      'Ends when learner returns to designated area and remains for 10 seconds.',
      'Walking away from table to couch when transition cue is delivered.',
      'Transitioning to play mat after completing token board.',
      'Avg 75s per episode across baseline',
      75,
      15,
      'Reduce episode duration of leaving designated area to ≤ 15s.',
      'Request a break using PECS card on ≥ 80% of opportunities.',
      'Average duration ≤ 15s across 3 consecutive sessions',
      1,
      bpLeLeaveHist,
      seedTs,
      'Dr. Dana Rivera, BCBA',
      'active'
    );

    const bp3Def = 'Audible crying with or without tears lasting ≥ 5 seconds following removal or denial of a preferred item.';
    const bp3Hist = JSON.stringify(buildInitialBehaviorHistory({ definition: bp3Def, measurement_type: 'duration', updated_at: seedTs }));
    run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le,
      'Crying / Tangible Protest',
      bp3Def,
      'duration',
      'Tangible',
      'Mild: Whimpering <30s; Moderate: Crying 30s–2m; Severe: Crying >2m with flopping',
      'Begins after 5 consecutive seconds of audible crying or whining following denied/removed tangible.',
      'Ends after 10 consecutive seconds of calm breathing and absence of vocal protest.',
      'Crying and dropping to knees when train set timer rings; sobbing when peer holds preferred toy.',
      'Brief (<3s) sigh when turn ends; crying after bumping knee on gym mat.',
      'Avg 145s per episode (4.8 mins total per session)',
      145,
      20,
      'Reduce average crying episode duration from 145s to ≤ 20s per occurrence.',
      'Exchange PECS "My Turn Please" or "Wait" card and tolerate 2-minute visual timer on ≥ 80% of opportunities.',
      'Average duration ≤ 20s across 3 consecutive sessions',
      1,
      bp3Hist,
      seedTs,
      'Dr. Dana Rivera, BCBA',
      'active'
    );

    // Seed continuous & interval behavior_events for Eleanor across sessions 1, 2, 3
    const t3 = new Date(Date.now() - 3 * 86400000).toISOString();
    const t2 = new Date(Date.now() - 2 * 86400000).toISOString();
    const t1 = new Date(Date.now() - 1 * 86400000).toISOString();
    run('INSERT INTO behavior_events(client_id,session_id,behavior_id,behavior_name,user_id,ts,measurement_type,count,duration_sec,latency_sec,irt_sec,interval_total,interval_occurred,intensity,setting,activity,people_present,notes,definition_version,definition_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el, 1, bp1, 'Screaming / Vocal Protest', rbt, t3, 'frequency', 2, 65, 8, 240, 0, 0, 'Moderate', 'School', 'Pre-Lunch Clean-Up', 'RBT, Peer', 'Used 2-min sand timer; de-escalated', 1, bp1Def);
    run('INSERT INTO behavior_events(client_id,session_id,behavior_id,behavior_name,user_id,ts,measurement_type,count,duration_sec,latency_sec,irt_sec,interval_total,interval_occurred,intensity,setting,activity,people_present,notes,definition_version,definition_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el, 2, bp1, 'Screaming / Vocal Protest', rbt, t2, 'duration', 1, 25, 14, 420, 0, 0, 'Mild', 'School', 'LEGO Center Free Play', 'RBT, Peer', 'Prompted "My turn" FCT card', 1, bp1Def);
    run('INSERT INTO behavior_events(client_id,session_id,behavior_id,behavior_name,user_id,ts,measurement_type,count,duration_sec,latency_sec,irt_sec,interval_total,interval_occurred,intensity,setting,activity,people_present,notes,definition_version,definition_snapshot) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el, 3, bp2, 'Task Refusal / Leaving Tabletop', rbt, t1, 'partial_interval', 1, 20, 18, 0, 10, 2, 'Mild', 'School', 'DTT Tabletop Block', 'RBT', '2/10 intervals (20%) occurred during 15-min block', 1, bp2Def);
    all('SELECT * FROM behavior_programs').forEach((bpRow) => {
      const existingMethods = parse(bpRow.measurement_methods_json);
      if (!Array.isArray(existingMethods) || !existingMethods.length) {
        const methods = (Number(bpRow.client_id) === Number(el) && /scream/i.test(bpRow.name || ''))
          ? buildDefaultScreamMultiMethods()
          : G.validateAndNormalizeMeasurementMethods(null, bpRow, { strictValidation: false }).methods;
        run('UPDATE behavior_programs SET measurement_methods_json=? WHERE id=?', JSON.stringify(methods), bpRow.id);
      }
    });
  }

  if (!get('SELECT COUNT(*) c FROM task_analyses WHERE client_id=?', el).c) {
    const steps = [
      '1. Stand at sink and turn on warm water faucet',
      '2. Wet both hands under running water',
      '3. Press soap dispenser 1 time',
      '4. Rub palms and backs of hands together for 15 seconds',
      '5. Rinse all soap off hands and turn off faucet',
      '6. Dry hands with paper towel and place in bin'
    ];
    const logs = [
      { date: new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10), staff: 'Sam Lee, RBT', indepSteps: 3, totalSteps: 6, pct: 50, numDenom: '3/6', durationSec: 95, stepResults: ['I', 'I', 'I', 'G', 'V', 'PP'] },
      { date: new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10), staff: 'Sam Lee, RBT', indepSteps: 4, totalSteps: 6, pct: 67, numDenom: '4/6', durationSec: 82, stepResults: ['I', 'I', 'I', 'I', 'G', 'V'] },
      { date: new Date(Date.now() - 1 * 86400000).toISOString().slice(0, 10), staff: 'Sam Lee, RBT', indepSteps: 5, totalSteps: 6, pct: 83, numDenom: '5/6', durationSec: 70, stepResults: ['I', 'I', 'I', 'I', 'I', 'G'] }
    ];
    run('INSERT INTO task_analyses(client_id,title,chaining_type,steps_json,logs_json,status) VALUES(?,?,?,?,?,?)',
      el, 'Independent Handwashing Routine (Before Lunch)', 'Forward Chaining', JSON.stringify(steps), JSON.stringify(logs), 'active');
  }

  if (!get('SELECT COUNT(*) c FROM fidelity_ioa_logs WHERE client_id=?', el).c) {
    const fidData = {
      checklist: [
        { item: 'Prepared instructional materials & reinforcers prior to SD', correct: true },
        { item: 'Delivered clear, concise discriminative stimulus (SD) without repeating', correct: true },
        { item: 'Implemented configured Least-to-Most prompt hierarchy accurately', correct: true },
        { item: 'Delivered immediate differential reinforcement within 3 seconds', correct: true },
        { item: 'Recorded trial-by-trial and ABC data immediately after opportunity', correct: true },
        { item: 'Implemented proactive antecedent visual countdown before transition', correct: true }
      ],
      fidelityNumDenom: '6/6',
      ioaMethod: 'trial_by_trial',
      ioaNumDenom: '11/12',
      obs1: ['I', 'I', 'V', 'I', 'G', 'I', 'I', 'I', 'V', 'I', 'I', 'I'],
      obs2: ['I', 'I', 'V', 'I', 'M', 'I', 'I', 'I', 'V', 'I', 'I', 'I']
    };
    run('INSERT INTO fidelity_ioa_logs(client_id,session_id,bcba_id,rbt_id,ts,log_type,fidelity_pct,ioa_pct,data_json,notes) VALUES(?,?,?,?,?,?,?,?,?,?)',
      el, 3, bcba, rbt, new Date().toISOString(), 'both', 100, 92, JSON.stringify(fidData),
      'Treatment Integrity: 6/6 (100%) procedural steps implemented correctly. Interobserver Agreement (IOA): 11/12 (92%) trial-by-trial agreement between Sam Lee (RBT) and Dr. Dana Rivera (BCBA).');
  }

  if (!get('SELECT COUNT(*) c FROM client_assessments WHERE client_id=?', el).c) {
    const nowIso = new Date().toISOString();
    const assessDate = new Date(Date.now() - 14 * 86400000).toISOString().slice(0, 10);
    const elVbId = run(
      'INSERT INTO client_assessments(client_id,assessment_ref_id,assessment_name,edition,assessor_name,assessor_role,assessment_date,report_date,status,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      el, 'vbmapp', 'VB-MAPP', '2nd Edition (Milestones & Barriers)', 'Dr. Dana Rivera, BCBA', 'BCBA', assessDate, assessDate, 'Completed',
      'Clinician-entered milestone and barriers summary across Mand, Social Play, and Classroom Routines.', nowIso
    ).lastInsertRowid;
    const elAbllsId = run(
      'INSERT INTO client_assessments(client_id,assessment_ref_id,assessment_name,edition,assessor_name,assessor_role,assessment_date,report_date,status,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      el, 'abllsr', 'ABLLS-R', 'Revised Criterion-Referenced Review', 'Dr. Dana Rivera, BCBA', 'BCBA', assessDate, assessDate, 'Completed',
      'Focused review of Classroom Routines, Social Interaction, and Self-Help Dressing/Grooming domains.', nowIso
    ).lastInsertRowid;

    const fEl1 = run(
      'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el, elVbId, 'VB-MAPP', 'Mand',
      'Learner requests preferred items when visible but does not consistently request a break during challenging activities',
      'Level 2 Mand — 15% independent on break requests',
      'VB-MAPP Mand & Barriers Summary + Classroom Probe',
      'Structured tabletop & pre-lunch clean-up transitions',
      'Strong vocal repertoire (full sentences) for visible preferred tangibles (LEGO, stickers)',
      'Requires functional communication training (FCT) to request a break prior to vocal protest',
      '',
      'priority_goal',
      'Dr. Dana Rivera, BCBA',
      nowIso
    ).lastInsertRowid;

    run(
      'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el, elVbId, 'VB-MAPP', 'Social Behavior and Social Play',
      'Learner engages in parallel LEGO construction near peers but requires adult gestural or verbal prompts to wait for a turn or share materials',
      'Level 2 Social Play — 20% independent turn-taking',
      'VB-MAPP Social Behavior Observation',
      'Classroom LEGO Center & Small Group Play',
      'Tolerates peer proximity during parallel play for up to 10 minutes',
      'Needs structured turn-taking and peer sharing opportunities with visual wait timer',
      '',
      'priority_goal',
      'Dr. Dana Rivera, BCBA',
      nowIso
    );

    run(
      'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el, elAbllsId, 'ABLLS-R', 'Grooming',
      'Completes 4 of 6 handwashing routine steps independently; requires model or gestural prompt to scrub backs of hands for 15s and turn off faucet',
      '67% Task Analysis Steps Independent (4/6)',
      'ABLLS-R Self-Help Probe',
      'School Restroom before lunch',
      'Independently turns on water, wets hands, and pumps soap',
      'Forward chaining on steps 4–5 of handwashing task analysis',
      '',
      'priority_goal',
      'Dr. Dana Rivera, BCBA',
      nowIso
    );

    // Pre-seed Smart Goal Draft for Eleanor linked to Finding #1
    const elDraftAnalysis = G.analyzeSmartGoal({
      rawGoalText: 'When experiencing task demands or frustration, Eleanor will independently request a break using an approved communication modality without interfering behavior.',
      clientName: 'Eleanor',
      communicationModality: 'Vocal phrase ("Break please") or Break card',
      domain: 'Communication (Requests / Mands)',
      findingId: fEl1,
      findingText: 'Learner requests preferred items when visible but does not consistently request a break during challenging activities'
    });
    run(
      'INSERT INTO smart_goal_drafts(client_id,finding_id,goal_type,raw_goal_text,refined_goal_text,domain,operational_definition,onset_criteria,offset_criteria,episode_rule,examples,non_examples,exclusions,primary_measurement,secondary_measurement,measurement_rationale,data_fields_json,sample_rows_json,clarity_json,baseline_data,mastery_criteria,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el,
      fEl1,
      elDraftAnalysis.goalType,
      elDraftAnalysis.rawGoalText,
      elDraftAnalysis.clarityCheck.refinedGoalText,
      elDraftAnalysis.domain,
      elDraftAnalysis.operationalDefinition.targetResponse,
      elDraftAnalysis.operationalDefinition.onsetCriteria,
      elDraftAnalysis.operationalDefinition.offsetCriteria,
      elDraftAnalysis.operationalDefinition.episodeRule,
      (elDraftAnalysis.operationalDefinition.examples || []).join('; '),
      (elDraftAnalysis.operationalDefinition.nonExamples || []).join('; '),
      (elDraftAnalysis.operationalDefinition.exclusions || []).join('; '),
      elDraftAnalysis.measurementPlan.primaryMeasurement,
      elDraftAnalysis.measurementPlan.secondaryMeasurement,
      elDraftAnalysis.measurementPlan.rationale,
      JSON.stringify(elDraftAnalysis.dataCollectionPlan.dataFields),
      JSON.stringify(elDraftAnalysis.dataCollectionPlan.sampleRows),
      JSON.stringify(elDraftAnalysis.clarityCheck),
      '15% independent across baseline opportunities',
      elDraftAnalysis.masteryRecommendation.suggestedCriterion,
      'draft',
      'Dr. Dana Rivera, BCBA',
      nowIso
    );
  }

  if (le && !get('SELECT COUNT(*) c FROM client_assessments WHERE client_id=?', le).c) {
    const nowIso = new Date().toISOString();
    const assessDate = new Date(Date.now() - 10 * 86400000).toISOString().slice(0, 10);
    const leEflId = run(
      'INSERT INTO client_assessments(client_id,assessment_ref_id,assessment_name,edition,assessor_name,assessor_role,assessment_date,report_date,status,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      le, 'efl', 'Essential for Living (EFL)', 'Essential Eight & Functional Skills Review', 'Dr. Dana Rivera, BCBA', 'BCBA', assessDate, assessDate, 'Completed',
      'Clinician-entered Essential Eight assessment focusing on PECS/vocal mands, accepting transitions, and requesting assistance.', nowIso
    ).lastInsertRowid;

    const fLe1 = run(
      'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le, leEflId, 'Essential for Living (EFL)', 'Accepting Removals, Transitions, Sharing, and Turns',
      'Following a transition cue from preferred train play to table work, learner delays 15–30 seconds or cries before initiating movement toward the next activity',
      'Mean baseline transition latency: 18 seconds (20% ≤ 5s)',
      'EFL Transition Probe & Home Observation',
      'Home therapy transitions between play area and table',
      'Responds well to visual sand timers and train-themed token boards',
      'Target rapid initiation of movement within 5 seconds of transition cue',
      '',
      'priority_goal',
      'Dr. Dana Rivera, BCBA',
      nowIso
    ).lastInsertRowid;

    run(
      'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le, leEflId, 'Essential for Living (EFL)', 'Requests (Mands)',
      'When assistance is needed during a daily activity (e.g., opening a bubble jar or connecting train tracks), learner whines rather than independently requesting help',
      '10% independent help requests across opportunities',
      'EFL Communication Probe',
      'Home play & snack routines',
      'Demonstrates PECS Phase III discrimination for preferred items',
      'Teach independent "Help please" PECS exchange or 2-word vocal request',
      '',
      'priority_goal',
      'Dr. Dana Rivera, BCBA',
      nowIso
    );

    const leDraftAnalysis = G.analyzeSmartGoal({
      rawGoalText: 'Leon will initiate movement toward the next activity within 5 seconds of a transition cue.',
      clientName: 'Leon',
      communicationModality: 'PECS Phase III & 2-word vocal requests',
      domain: 'Classroom Routines & Transitions',
      findingId: fLe1,
      findingText: 'Following a transition cue from preferred train play to table work, learner delays 15–30 seconds or cries before initiating movement toward the next activity'
    });
    run(
      'INSERT INTO smart_goal_drafts(client_id,finding_id,goal_type,raw_goal_text,refined_goal_text,domain,operational_definition,onset_criteria,offset_criteria,episode_rule,examples,non_examples,exclusions,primary_measurement,secondary_measurement,measurement_rationale,data_fields_json,sample_rows_json,clarity_json,baseline_data,mastery_criteria,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le,
      fLe1,
      leDraftAnalysis.goalType,
      leDraftAnalysis.rawGoalText,
      leDraftAnalysis.clarityCheck.refinedGoalText,
      leDraftAnalysis.domain,
      leDraftAnalysis.operationalDefinition.targetResponse,
      leDraftAnalysis.operationalDefinition.onsetCriteria,
      leDraftAnalysis.operationalDefinition.offsetCriteria,
      leDraftAnalysis.operationalDefinition.episodeRule,
      (leDraftAnalysis.operationalDefinition.examples || []).join('; '),
      (leDraftAnalysis.operationalDefinition.nonExamples || []).join('; '),
      (leDraftAnalysis.operationalDefinition.exclusions || []).join('; '),
      leDraftAnalysis.measurementPlan.primaryMeasurement,
      leDraftAnalysis.measurementPlan.secondaryMeasurement,
      leDraftAnalysis.measurementPlan.rationale,
      JSON.stringify(leDraftAnalysis.dataCollectionPlan.dataFields),
      JSON.stringify(leDraftAnalysis.dataCollectionPlan.sampleRows),
      JSON.stringify(leDraftAnalysis.clarityCheck),
      'Mean latency 18s (20% of opportunities ≤ 5s)',
      leDraftAnalysis.masteryRecommendation.suggestedCriterion,
      'draft',
      'Dr. Dana Rivera, BCBA',
      nowIso
    );
  }
}

function enforceSuperAdminPolicy() {
  if (SUPER_ADMIN_ENV_CONFIGURED) {
    const existing = get('SELECT * FROM users WHERE email=?', SUPER_ADMIN_ENV_EMAIL);
    if (!existing) {
      run(
        'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
        SUPER_ADMIN_ENV_NAME,
        SUPER_ADMIN_ENV_EMAIL,
        hash(SUPER_ADMIN_ENV_PASSWORD),
        'SUPER_ADMIN',
        FB.generateFirebaseUid(SUPER_ADMIN_ENV_EMAIL),
        new Date().toISOString(),
        0
      );
    } else {
      const pwMatches = verify(SUPER_ADMIN_ENV_PASSWORD, existing.pw);
      if (existing.role !== 'SUPER_ADMIN' || Number(existing.clinic_id) !== 0 || !pwMatches || existing.name !== SUPER_ADMIN_ENV_NAME) {
        run(
          'UPDATE users SET name=?, pw=?, role=?, clinic_id=? WHERE id=?',
          SUPER_ADMIN_ENV_NAME,
          pwMatches ? existing.pw : hash(SUPER_ADMIN_ENV_PASSWORD),
          'SUPER_ADMIN',
          0,
          existing.id
        );
      }
    }
    // Purge any stale demo or rogue SUPER_ADMIN accounts that do not match the configured env email
    const stale = all("SELECT id,email FROM users WHERE role='SUPER_ADMIN' OR email='founder@eba.test'");
    for (const sUsr of stale) {
      if (String(sUsr.email || '').toLowerCase() !== SUPER_ADMIN_ENV_EMAIL) {
        try { run('DELETE FROM user_sessions WHERE user_id=?', sUsr.id); } catch (e) {}
        try { run('DELETE FROM users WHERE id=?', sUsr.id); } catch (e) {}
      }
    }
  } else if (ALLOW_DEMO_SUPER_ADMIN) {
    if (!get("SELECT id FROM users WHERE email='founder@eba.test'")) {
      run(
        'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
        'Aazim — EBA Platform Founder',
        'founder@eba.test',
        hash('password'),
        'SUPER_ADMIN',
        FB.generateFirebaseUid('founder@eba.test'),
        new Date().toISOString(),
        0
      );
    }
  } else {
    // Neither env Super-Admin nor local-only demo override is enabled -> remove all SUPER_ADMIN accounts
    const stale = all("SELECT id FROM users WHERE role='SUPER_ADMIN' OR email='founder@eba.test'");
    for (const sUsr of stale) {
      try { run('DELETE FROM user_sessions WHERE user_id=?', sUsr.id); } catch (e) {}
      try { run('DELETE FROM users WHERE id=?', sUsr.id); } catch (e) {}
    }
  }
}

const CLIENT_VAULT_BLOCKED_TABLES = new Set(['user_sessions', 'staff_invites', 'clinic_licenses', 'clinics', 'audit_logs', 'leads', 'password_reset_tokens', 'mfa_consumed_challenges', 'rate_limits', 'native_sessions', 'field_mutations']);

function sanitizeSnapshotForMerge(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.tables) return snapshot;
  const cleanTables = {};
  Object.entries(snapshot.tables).forEach(([tName, rows]) => {
    if (CLIENT_VAULT_BLOCKED_TABLES.has(tName)) return;
    cleanTables[tName] = rows;
  });
  if (Array.isArray(cleanTables.users)) {
    cleanTables.users = cleanTables.users
      .filter((usr) => {
        if (!usr || typeof usr !== 'object') return false;
        const role = String(usr.role || '').toUpperCase();
        const em = String(usr.email || '').trim().toLowerCase();
        if (role === 'SUPER_ADMIN' || em === 'founder@eba.test') return false;
        if (SUPER_ADMIN_ENV_EMAIL && em === SUPER_ADMIN_ENV_EMAIL) return false;
        return (Number(usr.clinic_id) || 1) === 1;
      })
      .map((usr) => ({
        ...usr,
        mfa_enabled: 0,
        mfa_secret: '',
        mfa_recovery_hashes: '[]'
      }));
  }
  return { ...snapshot, tables: cleanTables };
}

function stripSuperAdminFromClientSnapshot(snapshot) {
  if (!snapshot || typeof snapshot !== 'object' || !snapshot.tables) return snapshot;
  const cleanTables = {};
  Object.entries(snapshot.tables).forEach(([tName, rows]) => {
    if (CLIENT_VAULT_BLOCKED_TABLES.has(tName)) return;
    if (!Array.isArray(rows)) {
      cleanTables[tName] = rows;
      return;
    }
    if (tName === 'users') {
      cleanTables.users = rows
        .filter((usr) => {
          if (!usr || typeof usr !== 'object') return false;
          return String(usr.role || '').toUpperCase() !== 'SUPER_ADMIN' && (Number(usr.clinic_id) || 1) === 1;
        })
        .map((usr) => ({
          ...usr,
          mfa_secret: '',
          mfa_recovery_hashes: '[]'
        }));
      return;
    }
    if (tName === 'clients') {
      cleanTables.clients = rows.filter((c) => c && (Number(c.clinic_id) || 1) === 1);
      return;
    }
    if (tName === 'reauth_reports') {
      cleanTables.reauth_reports = rows.filter((r) => r && (Number(r.clinic_id) || 1) === 1);
      return;
    }
    if (RCM_TABLE_SET.has(tName)) {
      cleanTables[tName] = rows.filter((r) => r && (Number(r.clinic_id) || 1) === 1);
      return;
    }
    if (tName === 'staff_profiles') {
      cleanTables.staff_profiles = rows.filter((r) => r && (Number(r.clinic_id) || 1) === 1);
      return;
    }
    if (tName === 'staff_documents') {
      cleanTables.staff_documents = rows.filter((r) => r && (Number(r.clinic_id) || 1) === 1);
      return;
    }
    cleanTables[tName] = rows;
  });
  return signVaultPayload({ ...snapshot, tables: cleanTables });
}

isSeeding = true;
if (!get('SELECT COUNT(*) c FROM users').c) {
  if (!PRODUCTION_MODE) {
    seed();
  }
}
enforceSuperAdminPolicy();

// ---------- Clinical Staff Profiles, Credential Compliance & Assignment Compatibility Engine ----------
const DEFAULT_COMPLIANCE_CONFIG = {
  reminder_days: [90, 60, 30],
  compatibility_rules: {
    credential_expired: 'warning',
    qualification_lapsed: 'warning',
    payer_not_enrolled: 'warning',
    missing_supervisor: 'warning',
    role_service_mismatch: 'warning',
    auth_exhausted: 'warning'
  }
};

const STAFF_DOC_TYPES = {
  rbt_certification: { label: 'RBT Certification', category: 'credential', restricted: false },
  bcba_certification: { label: 'BCBA / BCaBA Certification', category: 'credential', restricted: false },
  state_license: { label: 'State License', category: 'credential', restricted: false },
  cpr_first_aid: { label: 'CPR / First Aid Certification', category: 'qualification', restricted: false },
  background_clearance: { label: 'Background Clearance Documentation', category: 'qualification', restricted: false },
  competency_assessment: { label: 'Competency Assessment', category: 'qualification', restricted: false },
  training_certificate: { label: 'Training Certificate', category: 'training', restricted: false },
  payer_credentialing: { label: 'Payer Enrollment / Credentialing Letter', category: 'payer', restricted: false },
  employment_document: { label: 'Employment Document', category: 'hr', restricted: true }
};

const STAFF_ROLE_TEMPLATES = {
  RBT: {
    label: 'RBT',
    job_title: 'Registered Behavior Technician',
    credential_type: 'BACB RBT',
    issuing_org: 'BACB',
    primary_service_code: '97153',
    approved_service_codes: '97153',
    supervision_requirement_pct: 5,
    supervision_requirement_note: 'Configured by agency (5% BACB monthly minimum)',
    caseload_capacity: 4,
    requires_supervisor: true,
    requires_state_license: false,
    requires_npi: false
  },
  BCBA: {
    label: 'BCBA',
    job_title: 'Board Certified Behavior Analyst',
    credential_type: 'BACB BCBA',
    issuing_org: 'BACB',
    primary_service_code: '97155',
    approved_service_codes: '97151, 97155, 97156',
    supervision_requirement_pct: 0,
    supervision_requirement_note: 'Clinical Supervisor (provides BACB 5% oversight)',
    caseload_capacity: 12,
    requires_supervisor: false,
    requires_state_license: true,
    requires_npi: true
  },
  BCaBA: {
    label: 'BCaBA',
    job_title: 'Board Certified Assistant Behavior Analyst',
    credential_type: 'BACB BCaBA',
    issuing_org: 'BACB',
    primary_service_code: '97155',
    approved_service_codes: '97153, 97155',
    supervision_requirement_pct: 5,
    supervision_requirement_note: 'Requires ongoing BCBA supervision per BACB guidelines',
    caseload_capacity: 8,
    requires_supervisor: true,
    requires_state_license: true,
    requires_npi: true
  },
  ADMIN: {
    label: 'Clinical Director / Administrator',
    job_title: 'Clinical Operations Administrator',
    credential_type: 'Clinical Director / Admin',
    issuing_org: 'Agency Governance',
    primary_service_code: 'Admin',
    approved_service_codes: 'Clinical Governance, Scheduling, Compliance',
    supervision_requirement_pct: 0,
    supervision_requirement_note: 'Administrative / clinical governance oversight',
    caseload_capacity: 0,
    requires_supervisor: false,
    requires_state_license: false,
    requires_npi: false
  }
};

function getComplianceConfig(clinicId = 1) {
  const cid = Math.max(1, Number(clinicId) || 1);
  const key = `compliance_config_c${cid}`;
  const row = get('SELECT * FROM meta WHERE key=?', key);
  const raw = row ? (parse(row.value_json) || {}) : {};
  const reminderDays = Array.isArray(raw.reminder_days) && raw.reminder_days.length
    ? [...new Set(raw.reminder_days.map((d) => Math.max(1, Math.min(365, Math.round(Number(d) || 0)))).filter(Boolean))].sort((a, b) => b - a)
    : [...DEFAULT_COMPLIANCE_CONFIG.reminder_days];
  const rules = { ...DEFAULT_COMPLIANCE_CONFIG.compatibility_rules };
  if (raw.compatibility_rules && typeof raw.compatibility_rules === 'object') {
    Object.keys(rules).forEach((k) => {
      const v = String(raw.compatibility_rules[k] || '').toLowerCase();
      if (v === 'hard_stop' || v === 'warning') rules[k] = v;
    });
  }
  return {
    clinic_id: cid,
    reminder_days: reminderDays,
    compatibility_rules: rules,
    updated_at: raw.updated_at || '',
    updated_by: raw.updated_by || ''
  };
}

function saveComplianceConfig(cfg, clinicId = 1, actorName = '') {
  const cid = Math.max(1, Number(clinicId) || 1);
  const key = `compliance_config_c${cid}`;
  const nowIso = new Date().toISOString();
  const payload = {
    reminder_days: Array.isArray(cfg.reminder_days) && cfg.reminder_days.length
      ? [...new Set(cfg.reminder_days.map((d) => Math.max(1, Math.min(365, Math.round(Number(d) || 0)))).filter(Boolean))].sort((a, b) => b - a)
      : [90, 60, 30],
    compatibility_rules: { ...DEFAULT_COMPLIANCE_CONFIG.compatibility_rules, ...(cfg.compatibility_rules || {}) },
    updated_at: nowIso,
    updated_by: actorName || cfg.updated_by || ''
  };
  const ex = get('SELECT id FROM meta WHERE key=?', key);
  if (ex) {
    run('UPDATE meta SET value_json=?, updated_at=? WHERE key=?', JSON.stringify(payload), nowIso, key);
  } else {
    run('INSERT INTO meta(key, value_json, updated_at) VALUES(?,?,?)', key, JSON.stringify(payload), nowIso);
  }
  return getComplianceConfig(cid);
}

function maskSensitiveCode(val, allowFull = false) {
  const s = String(val || '').trim();
  if (!s) return '';
  if (allowFull) return s;
  if (s.length <= 4) return '••••';
  return `••••-${s.slice(-4)}`;
}

function daysUntilIsoDate(isoDate, asOfIso = '') {
  const target = String(isoDate || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) return null;
  const ref = /^\d{4}-\d{2}-\d{2}$/.test(String(asOfIso || '').slice(0, 10))
    ? String(asOfIso).slice(0, 10)
    : getLocalDate();
  const tMs = new Date(`${target}T00:00:00Z`).getTime();
  const rMs = new Date(`${ref}T00:00:00Z`).getTime();
  if (!Number.isFinite(tMs) || !Number.isFinite(rMs)) return null;
  return Math.round((tMs - rMs) / 86400000);
}

function staffDateOffsetIso(daysOffset) {
  return getLocalDate(new Date(Date.now() + Number(daysOffset || 0) * 86400000));
}

function defaultRoleTemplateForUser(userRow) {
  const role = String((userRow && userRow.role) || 'RBT').toUpperCase();
  if (role === 'BCBA') return 'BCBA';
  if (role === 'RBT') return 'RBT';
  if (role === 'BCABA') return 'BCaBA';
  return 'ADMIN';
}

function getOrCreateStaffProfileRow(userRow) {
  if (!userRow || !userRow.id) return null;
  const existing = get('SELECT * FROM staff_profiles WHERE user_id=?', Number(userRow.id));
  if (existing) return existing;
  const tplKey = defaultRoleTemplateForUser(userRow);
  const tpl = STAFF_ROLE_TEMPLATES[tplKey] || STAFF_ROLE_TEMPLATES.RBT;
  const uClinic = Number(userRow.clinic_id) || 1;
  const clinicBcba = all('SELECT id,role,clinic_id FROM users').find((u) =>
    (Number(u.clinic_id) || 1) === uClinic && u.role === 'BCBA' && Number(u.id) !== Number(userRow.id)
  );
  const nowIso = new Date().toISOString();
  const hireDate = String(userRow.created_at || nowIso).slice(0, 10);
  const code = `STF-${String(userRow.id).padStart(3, '0')}`;
  const isOwner = String(userRow.role || '').toUpperCase() === 'OWNER';
  const jobTitle = isOwner ? 'Clinical Director / Practice Owner' : tpl.job_title;
  run(
    `INSERT INTO staff_profiles(
      user_id, clinic_id, staff_code, job_title, role_template, phone,
      employment_status, employment_type, hire_date, work_locations,
      credential_type, issuing_org, cert_number, cert_status, cert_issue_date, cert_expiration_date,
      state_license_number, state_license_state, state_license_expiration,
      cpr_status, cpr_expiration_date, background_status, background_verified_date,
      competency_status, competency_date, required_trainings_json,
      npi_number, payer_enrollment_status, payer_enrollment_effective_date, payer_notes,
      supervising_bcba_id, primary_service_code, approved_service_codes,
      supervision_requirement_pct, supervision_requirement_note, caseload_capacity,
      verified_by, verified_at, verification_note, updated_by, updated_at
    ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    Number(userRow.id), uClinic, code, jobTitle, tplKey, '',
    'Active', 'Full-Time', hireDate, 'Clinic, Home, School',
    tpl.credential_type, tpl.issuing_org, '', 'pending_verification', '', '',
    '', '', '',
    'pending_verification', '', 'pending_verification', '',
    'pending_verification', '', JSON.stringify([
      { name: 'HIPAA Privacy & Security Annual Training', status: 'active_verified', completed_date: hireDate, expiration_date: staffDateOffsetIso(300) },
      { name: 'Crisis De-Escalation & Safety Care', status: 'pending_verification', completed_date: '', expiration_date: '' }
    ]),
    '', tplKey === 'ADMIN' ? 'not_required' : 'pending_enrollment', '', '',
    tpl.requires_supervisor && clinicBcba ? Number(clinicBcba.id) : null,
    tpl.primary_service_code, tpl.approved_service_codes,
    tpl.supervision_requirement_pct, tpl.supervision_requirement_note, tpl.caseload_capacity,
    '', '', '', 'System', nowIso
  );
  return get('SELECT * FROM staff_profiles WHERE user_id=?', Number(userRow.id));
}

function ensureStaffProfilesSeeded() {
  const staffUsers = all('SELECT * FROM users').filter((u) => ['RBT', 'BCBA', 'OWNER', 'ADMIN'].includes(String(u.role || '').toUpperCase()));
  if (!staffUsers.length) return;
  const primaryBcba = staffUsers.find((u) => u.email === 'bcba@eba.test') || staffUsers.find((u) => u.role === 'BCBA');
  const nowIso = new Date().toISOString();
  const todayIso = getLocalDate();

  staffUsers.forEach((usr) => {
    const existing = get('SELECT * FROM staff_profiles WHERE user_id=?', Number(usr.id));
    if (existing) return;
    const em = String(usr.email || '').toLowerCase();
    const uClinic = Number(usr.clinic_id) || 1;

    if (em === 'bcba@eba.test') {
      run(
        `INSERT INTO staff_profiles(
          user_id, clinic_id, staff_code, job_title, role_template, phone,
          employment_status, employment_type, hire_date, work_locations,
          credential_type, issuing_org, cert_number, cert_status, cert_issue_date, cert_expiration_date,
          state_license_number, state_license_state, state_license_expiration,
          cpr_status, cpr_expiration_date, background_status, background_verified_date,
          competency_status, competency_date, required_trainings_json,
          npi_number, payer_enrollment_status, payer_enrollment_effective_date, payer_notes,
          supervising_bcba_id, primary_service_code, approved_service_codes,
          supervision_requirement_pct, supervision_requirement_note, caseload_capacity,
          verified_by, verified_at, verification_note, updated_by, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        usr.id, uClinic, 'STF-001', 'Board Certified Behavior Analyst', 'BCBA', '(555) 204-8190',
        'Active', 'Full-Time', '2024-02-12', 'Clinic, Home, School',
        'BACB BCBA', 'BACB', '1-21-54829', 'active_verified', '2025-06-01', staffDateOffsetIso(380),
        'LBA-IL-09421', 'IL', staffDateOffsetIso(320),
        'active_verified', staffDateOffsetIso(290), 'active_verified', '2025-02-10',
        'active_verified', '2025-08-15', JSON.stringify([
          { name: 'BACB 8-Hour Supervision Training', status: 'active_verified', completed_date: '2025-01-20', expiration_date: staffDateOffsetIso(420) },
          { name: 'HIPAA Privacy & Security Annual Training', status: 'active_verified', completed_date: '2026-01-15', expiration_date: staffDateOffsetIso(300) },
          { name: 'Safety-Care Behavioral Safety Training', status: 'active_verified', completed_date: '2026-02-01', expiration_date: staffDateOffsetIso(310) }
        ]),
        '1942817503', 'enrolled_active', '2024-03-01', 'Credentialed with BCBS, Aetna, Cigna, Optum Commercial PPO',
        null, '97155', '97151, 97155, 97156',
        0, 'Clinical Supervisor (BACB 5% RBT oversight & protocol direction)', 12,
        'Sarah Jenkins (OWNER)', nowIso, 'Verified directly on BACB Registry & IDFPR state portal', 'Sarah Jenkins', nowIso
      );
      if (!get('SELECT id FROM staff_documents WHERE user_id=?', usr.id)) {
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'bcba_certification', 'BACB BCBA Active Certificate', 'Dr_Dana_Rivera_BCBA_Cert.pdf', 'application/pdf', 1, 'active_verified', '2025-06-01', staffDateOffsetIso(380), 'Sarah Jenkins', nowIso, 'Sarah Jenkins (OWNER)', nowIso, 'Matched BACB Cert #1-21-54829');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'state_license', 'Illinois Licensed Behavior Analyst (LBA)', 'Dr_Dana_Rivera_IL_LBA.pdf', 'application/pdf', 1, 'active_verified', '2025-05-01', staffDateOffsetIso(320), 'Sarah Jenkins', nowIso, 'Sarah Jenkins (OWNER)', nowIso, 'Active in good standing');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'cpr_first_aid', 'AHA BLS / Pediatric CPR & First Aid', 'Dr_Dana_Rivera_CPR.pdf', 'application/pdf', 1, 'active_verified', '2025-10-01', staffDateOffsetIso(290), 'Dr. Dana Rivera, BCBA', nowIso, 'Marcus Vance (ADMIN)', nowIso, 'AHA eCard verified');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'background_clearance', 'FBI Fingerprint & State Clearance', 'Dr_Dana_Rivera_Clearance.pdf', 'application/pdf', 1, 'active_verified', '2025-02-10', '', 'Sarah Jenkins', nowIso, 'Sarah Jenkins (OWNER)', nowIso, 'Clear — no findings');
      }
      return;
    }

    if (em === 'rbt@eba.test') {
      run(
        `INSERT INTO staff_profiles(
          user_id, clinic_id, staff_code, job_title, role_template, phone,
          employment_status, employment_type, hire_date, work_locations,
          credential_type, issuing_org, cert_number, cert_status, cert_issue_date, cert_expiration_date,
          state_license_number, state_license_state, state_license_expiration,
          cpr_status, cpr_expiration_date, background_status, background_verified_date,
          competency_status, competency_date, required_trainings_json,
          npi_number, payer_enrollment_status, payer_enrollment_effective_date, payer_notes,
          supervising_bcba_id, primary_service_code, approved_service_codes,
          supervision_requirement_pct, supervision_requirement_note, caseload_capacity,
          verified_by, verified_at, verification_note, updated_by, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        usr.id, uClinic, 'STF-002', 'Registered Behavior Technician', 'RBT', '(555) 391-4420',
        'Active', 'Full-Time', '2026-01-15', 'Clinic, Home, School',
        'BACB RBT', 'BACB', 'RBT-24-381904', 'active_verified', '2025-07-01', staffDateOffsetIso(210),
        '', '', '',
        'active_verified', staffDateOffsetIso(280), 'active_verified', '2026-01-10',
        'active_verified', '2026-01-14', JSON.stringify([
          { name: '40-Hour RBT Initial Training Certificate', status: 'active_verified', completed_date: '2025-06-12', expiration_date: '' },
          { name: 'HIPAA Privacy & Security Annual Training', status: 'active_verified', completed_date: '2026-01-16', expiration_date: staffDateOffsetIso(300) },
          { name: 'Mandated Reporter & Safety Care', status: 'active_verified', completed_date: '2026-01-18', expiration_date: staffDateOffsetIso(305) }
        ]),
        '1487920341', 'enrolled_active', '2026-02-01', 'Active under supervising BCBA group enrollment (BCBS / Aetna)',
        primaryBcba ? primaryBcba.id : null, '97153', '97153',
        5, 'Configured by agency (5% BACB monthly minimum · 2 contacts/mo)', 4,
        'Dr. Dana Rivera, BCBA', nowIso, 'BACB RBT Registry + Competency Assessment verified', 'Dr. Dana Rivera, BCBA', nowIso
      );
      if (!get('SELECT id FROM staff_documents WHERE user_id=?', usr.id)) {
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'rbt_certification', 'BACB RBT Certification', 'Sam_Lee_RBT_Certificate.pdf', 'application/pdf', 1, 'active_verified', '2025-07-01', staffDateOffsetIso(210), 'Sam Lee, RBT', nowIso, 'Dr. Dana Rivera, BCBA', nowIso, 'Active on BACB Registry');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'cpr_first_aid', 'Pediatric CPR & First Aid Card', 'Sam_Lee_CPR_Card.pdf', 'application/pdf', 1, 'active_verified', '2025-10-15', staffDateOffsetIso(280), 'Sam Lee, RBT', nowIso, 'Marcus Vance (ADMIN)', nowIso, 'Current Red Cross card verified');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'background_clearance', 'Background & DCFS Clearance', 'Sam_Lee_Background_Clearance.pdf', 'application/pdf', 1, 'active_verified', '2026-01-10', '', 'Marcus Vance', nowIso, 'Sarah Jenkins (OWNER)', nowIso, 'Cleared for home & school placement');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'training_certificate', '40-Hour RBT & Safety Care Certificates', 'Sam_Lee_Training_Packet.pdf', 'application/pdf', 1, 'active_verified', '2026-01-16', staffDateOffsetIso(300), 'Sam Lee, RBT', nowIso, 'Dr. Dana Rivera, BCBA', nowIso, 'All agency onboarding trainings completed');
      }
      return;
    }

    if (em === 'rbt2@eba.test') {
      run(
        `INSERT INTO staff_profiles(
          user_id, clinic_id, staff_code, job_title, role_template, phone,
          employment_status, employment_type, hire_date, work_locations,
          credential_type, issuing_org, cert_number, cert_status, cert_issue_date, cert_expiration_date,
          state_license_number, state_license_state, state_license_expiration,
          cpr_status, cpr_expiration_date, background_status, background_verified_date,
          competency_status, competency_date, required_trainings_json,
          npi_number, payer_enrollment_status, payer_enrollment_effective_date, payer_notes,
          supervising_bcba_id, primary_service_code, approved_service_codes,
          supervision_requirement_pct, supervision_requirement_note, caseload_capacity,
          verified_by, verified_at, verification_note, updated_by, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        usr.id, uClinic, 'STF-003', 'Registered Behavior Technician', 'RBT', '(555) 482-7731',
        'Active', 'Part-Time', '2025-05-05', 'Clinic, Home',
        'BACB RBT', 'BACB', 'RBT-25-419283', 'active_verified', '2025-05-01', staffDateOffsetIso(22),
        '', '', '',
        'active_verified', staffDateOffsetIso(50), 'active_verified', '2025-04-28',
        'pending_verification', todayIso, JSON.stringify([
          { name: '40-Hour RBT Initial Training Certificate', status: 'active_verified', completed_date: '2025-04-10', expiration_date: '' },
          { name: 'HIPAA Privacy & Security Annual Training', status: 'active_verified', completed_date: '2026-01-12', expiration_date: staffDateOffsetIso(295) }
        ]),
        '1528491032', 'enrolled_active', '2025-06-01', 'Credentialed for Home & Clinic 97153 sessions',
        primaryBcba ? primaryBcba.id : null, '97153', '97153',
        5, 'Configured by agency (5% BACB monthly minimum)', 3,
        'Dr. Dana Rivera, BCBA', nowIso, 'RBT renewal due within 30 days — competency reassessment submitted', 'Dr. Dana Rivera, BCBA', nowIso
      );
      if (!get('SELECT id FROM staff_documents WHERE user_id=?', usr.id)) {
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'rbt_certification', 'BACB RBT Certification (Renewal Due)', 'Jo_Park_RBT_Cert.pdf', 'application/pdf', 1, 'active_verified', '2025-05-01', staffDateOffsetIso(22), 'Jo Park, RBT', nowIso, 'Dr. Dana Rivera, BCBA', nowIso, 'Renewal window open (22 days remaining)');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'cpr_first_aid', 'CPR / First Aid Certification', 'Jo_Park_CPR.pdf', 'application/pdf', 1, 'active_verified', '2025-02-15', staffDateOffsetIso(50), 'Jo Park, RBT', nowIso, 'Marcus Vance (ADMIN)', nowIso, '60-day renewal reminder active');
        run('INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          usr.id, uClinic, 'competency_assessment', '2027 RBT Renewal Competency Assessment', 'Jo_Park_Renewal_Comp.pdf', 'application/pdf', 1, 'pending_verification', todayIso, '', 'Jo Park, RBT', nowIso, '', '', 'Awaiting supervising BCBA verification');
      }
      return;
    }

    if (em === 'owner@eba.test' || em === 'admin@eba.test') {
      const isOwner = em === 'owner@eba.test';
      run(
        `INSERT INTO staff_profiles(
          user_id, clinic_id, staff_code, job_title, role_template, phone,
          employment_status, employment_type, hire_date, work_locations,
          credential_type, issuing_org, cert_number, cert_status, cert_issue_date, cert_expiration_date,
          state_license_number, state_license_state, state_license_expiration,
          cpr_status, cpr_expiration_date, background_status, background_verified_date,
          competency_status, competency_date, required_trainings_json,
          npi_number, payer_enrollment_status, payer_enrollment_effective_date, payer_notes,
          supervising_bcba_id, primary_service_code, approved_service_codes,
          supervision_requirement_pct, supervision_requirement_note, caseload_capacity,
          verified_by, verified_at, verification_note, updated_by, updated_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        usr.id, uClinic, isOwner ? 'STF-004' : 'STF-005',
        isOwner ? 'Clinical Director / Practice Owner' : 'Clinical Operations Administrator', 'ADMIN',
        isOwner ? '(555) 201-9000' : '(555) 201-9044',
        'Active', 'Full-Time', '2024-01-02', 'Clinic',
        'Clinical Director / Admin', 'Agency Governance', isOwner ? 'DIR-001' : 'ADM-002', 'active_verified', '2024-01-02', '',
        '', '', '',
        'active_verified', staffDateOffsetIso(310), 'active_verified', '2024-01-02',
        'active_verified', '2024-01-02', JSON.stringify([
          { name: 'HIPAA Security Officer & BAA Governance', status: 'active_verified', completed_date: '2026-01-05', expiration_date: staffDateOffsetIso(330) }
        ]),
        '', 'not_required', '', 'Administrative leadership role',
        null, 'Admin', isOwner ? 'Clinical Governance, Oversight, Billing' : 'Scheduling, Compliance, Claims',
        0, 'Administrative / governance oversight', 0,
        'System Governance', nowIso, 'Leadership onboarding verified', 'System', nowIso
      );
      return;
    }

    getOrCreateStaffProfileRow(usr);
  });
}

function classifyCredentialItem({ key, label, category, rawStatus, expirationDate, required = true, reminderDays = [90, 60, 30], asOfDate = '' }) {
  const cleanRaw = String(rawStatus || '').trim().toLowerCase();
  const daysLeft = expirationDate ? daysUntilIsoDate(expirationDate, asOfDate) : null;
  const maxRem = reminderDays.length ? Math.max(...reminderDays) : 90;
  let status = 'active_verified';
  let bucket = null;

  if (!required && (cleanRaw === 'not_required' || (!cleanRaw && !expirationDate))) {
    return { key, label, category, status: 'not_required', statusLabel: 'Not Required', expirationDate: '', daysLeft: null, reminderBucket: null };
  }
  if (cleanRaw === 'expired' || (daysLeft !== null && daysLeft < 0)) {
    status = 'expired';
  } else if (cleanRaw === 'missing' || (!cleanRaw && !expirationDate)) {
    status = 'missing';
  } else if (cleanRaw === 'pending_verification' || cleanRaw === 'pending_enrollment') {
    status = 'pending_verification';
  } else if (daysLeft !== null && daysLeft <= maxRem) {
    status = 'expiring_soon';
    const sortedAsc = [...reminderDays].sort((a, b) => a - b);
    bucket = sortedAsc.find((d) => daysLeft <= d) || maxRem;
  } else if (cleanRaw === 'lapsed' || cleanRaw === 'suspended') {
    status = 'expired';
  } else {
    status = 'active_verified';
  }

  const labelMap = {
    active_verified: 'Active / Verified',
    expiring_soon: bucket ? `Expiring in ${daysLeft}d (${bucket}d alert)` : `Expiring in ${daysLeft}d`,
    expired: daysLeft !== null ? `Expired (${Math.abs(daysLeft)}d ago)` : 'Expired',
    pending_verification: 'Pending Verification',
    missing: 'Missing'
  };
  return {
    key,
    label,
    category,
    status,
    statusLabel: labelMap[status] || status,
    expirationDate: expirationDate || '',
    daysLeft,
    reminderBucket: bucket
  };
}

function computeStaffCompliance(profileRow, docs = [], complianceCfg = DEFAULT_COMPLIANCE_CONFIG, asOfDate = '') {
  const tplKey = (profileRow && profileRow.role_template) || 'RBT';
  const tpl = STAFF_ROLE_TEMPLATES[tplKey] || STAFF_ROLE_TEMPLATES.RBT;
  const remDays = (complianceCfg && Array.isArray(complianceCfg.reminder_days)) ? complianceCfg.reminder_days : [90, 60, 30];

  const items = [
    classifyCredentialItem({
      key: 'professional_cert',
      label: profileRow.credential_type || tpl.credential_type,
      category: 'credential',
      rawStatus: profileRow.cert_status,
      expirationDate: profileRow.cert_expiration_date,
      required: true,
      reminderDays: remDays,
      asOfDate
    }),
    classifyCredentialItem({
      key: 'cpr_first_aid',
      label: 'CPR / First Aid',
      category: 'qualification',
      rawStatus: profileRow.cpr_status,
      expirationDate: profileRow.cpr_expiration_date,
      required: true,
      reminderDays: remDays,
      asOfDate
    }),
    classifyCredentialItem({
      key: 'background_clearance',
      label: 'Background Clearance',
      category: 'qualification',
      rawStatus: profileRow.background_status,
      expirationDate: '',
      required: true,
      reminderDays: remDays,
      asOfDate
    })
  ];

  if (tpl.requires_state_license || profileRow.state_license_number || profileRow.state_license_expiration) {
    items.push(classifyCredentialItem({
      key: 'state_license',
      label: `State License${profileRow.state_license_state ? ` (${profileRow.state_license_state})` : ''}`,
      category: 'credential',
      rawStatus: profileRow.state_license_number ? (profileRow.cert_status === 'active_verified' ? 'active_verified' : 'pending_verification') : 'missing',
      expirationDate: profileRow.state_license_expiration,
      required: Boolean(tpl.requires_state_license),
      reminderDays: remDays,
      asOfDate
    }));
  }

  if (tplKey === 'RBT' || tplKey === 'BCaBA') {
    items.push(classifyCredentialItem({
      key: 'competency_assessment',
      label: 'Competency Assessment',
      category: 'qualification',
      rawStatus: profileRow.competency_status,
      expirationDate: '',
      required: true,
      reminderDays: remDays,
      asOfDate
    }));
  }

  const payerRaw = String(profileRow.payer_enrollment_status || 'not_required');
  const payerItem = classifyCredentialItem({
    key: 'payer_enrollment',
    label: 'Payer Enrollment / Credentialing',
    category: 'payer',
    rawStatus: payerRaw === 'enrolled_active' ? 'active_verified' : (payerRaw === 'lapsed' ? 'expired' : (payerRaw === 'pending_enrollment' ? 'pending_verification' : payerRaw)),
    expirationDate: '',
    required: tplKey !== 'ADMIN',
    reminderDays: remDays,
    asOfDate
  });
  if (payerRaw === 'enrolled_active') payerItem.statusLabel = 'Enrolled / Active';
  else if (payerRaw === 'pending_enrollment') payerItem.statusLabel = 'Pending Enrollment';
  else if (payerRaw === 'lapsed') payerItem.statusLabel = 'Payer Lapsed';

  const requiredItems = items.filter((i) => i.status !== 'not_required');
  const expiredItems = requiredItems.filter((i) => i.status === 'expired');
  const missingItems = requiredItems.filter((i) => i.status === 'missing');
  const expiringItems = requiredItems.filter((i) => i.status === 'expiring_soon');
  const pendingItems = requiredItems.filter((i) => i.status === 'pending_verification');

  const docStatuses = (docs || []).map((d) => {
    const computed = classifyCredentialItem({
      key: `doc_${d.id}`,
      label: d.title || (STAFF_DOC_TYPES[d.doc_type] && STAFF_DOC_TYPES[d.doc_type].label) || d.doc_type,
      category: 'document',
      rawStatus: d.status,
      expirationDate: d.expiration_date,
      required: true,
      reminderDays: remDays,
      asOfDate
    });
    return { ...d, computed_status: computed.status, computed_label: computed.statusLabel, days_left: computed.daysLeft, reminder_bucket: computed.reminderBucket };
  });

  let overallStatus = 'active_verified';
  let overallLabel = 'Active / Verified';
  if (expiredItems.length) {
    overallStatus = 'expired';
    overallLabel = `Expired (${expiredItems[0].label})`;
  } else if (missingItems.length) {
    overallStatus = 'missing';
    overallLabel = `Missing (${missingItems[0].label})`;
  } else if (expiringItems.length) {
    overallStatus = 'expiring_soon';
    const soonest = [...expiringItems].sort((a, b) => (a.daysLeft ?? 999) - (b.daysLeft ?? 999))[0];
    overallLabel = `Expiring Soon (${soonest.daysLeft}d)`;
  } else if (pendingItems.length) {
    overallStatus = 'pending_verification';
    overallLabel = 'Pending Verification';
  }

  return {
    overall_status: overallStatus,
    overall_label: overallLabel,
    items,
    payer_item: payerItem,
    expired_items: expiredItems,
    expiring_items: expiringItems,
    pending_items: pendingItems,
    missing_items: missingItems,
    documents: docStatuses,
    next_expiration_date: requiredItems
      .filter((i) => i.expirationDate)
      .sort((a, b) => String(a.expirationDate).localeCompare(String(b.expirationDate)))[0]?.expirationDate || ''
  };
}

function summarizeAvailabilityForProfile(schedCfg, userId) {
  const avail = getStaffAvailabilityEntry(schedCfg, userId);
  const DAY_SHORT = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  const days = [];
  let weeklyHours = 0;
  for (let d = 1; d <= 7; d++) {
    const dow = d % 7;
    const rule = avail.workingHours[String(dow)];
    if (rule && rule.enabled) {
      const sM = parseTimeToMin(rule.start) ?? 480;
      const eM = parseTimeToMin(rule.end) ?? 1020;
      const hrs = Math.max(0, (eM - sM) / 60);
      weeklyHours += hrs;
      days.push({ dow, label: DAY_SHORT[dow], enabled: true, start: rule.start, end: rule.end, hours: +hrs.toFixed(1) });
    } else {
      days.push({ dow, label: DAY_SHORT[dow], enabled: false, start: '', end: '', hours: 0 });
    }
  }
  const activeDays = days.filter((x) => x.enabled);
  return {
    weeklyHours: +weeklyHours.toFixed(1),
    days,
    summaryText: activeDays.length ? `${activeDays.map((x) => x.label).join(', ')} (${+weeklyHours.toFixed(0)}h/wk)` : 'No active hours set'
  };
}

function hydrateStaffProfile(viewer, userRow, { includeAudit = false, includeDocuments = true, asOfDate = '' } = {}) {
  if (!userRow) return null;
  const uClinic = Number(userRow.clinic_id) || 1;
  const prof = getOrCreateStaffProfileRow(userRow);
  const compCfg = getComplianceConfig(uClinic);
  const schedCfg = getScheduleConfig(uClinic);
  const viewerRole = String((viewer && viewer.role) || '').toUpperCase();
  const isSelf = Boolean(viewer && Number(viewer.id) === Number(userRow.id));
  const isPrivileged = ['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(viewerRole);
  const isSupervisor = viewerRole === 'BCBA';

  let docs = includeDocuments
    ? all('SELECT * FROM staff_documents WHERE user_id=? ORDER BY id DESC', Number(userRow.id))
    : [];
  if (!isPrivileged && !isSelf) {
    docs = docs.filter((d) => !(STAFF_DOC_TYPES[d.doc_type] && STAFF_DOC_TYPES[d.doc_type].restricted));
  }
  const compliance = computeStaffCompliance(prof, docs, compCfg, asOfDate);

  const clinicClients = all('SELECT id,name,diagnosis,school,clinic_id FROM clients').filter((c) => (Number(c.clinic_id) || 1) === uClinic);
  const clinicClientMap = Object.fromEntries(clinicClients.map((c) => [Number(c.id), c]));
  const clinicUsers = all('SELECT id,name,email,role,clinic_id FROM users').filter((u) => (Number(u.clinic_id) || 1) === uClinic && ['RBT', 'BCBA', 'OWNER', 'ADMIN'].includes(u.role));
  const clinicUserMap = Object.fromEntries(clinicUsers.map((u) => [Number(u.id), u]));
  const allAsgn = all('SELECT client_id,user_id FROM assignments');

  const explicitClientIds = new Set(
    allAsgn.filter((a) => Number(a.user_id) === Number(userRow.id) && clinicClientMap[Number(a.client_id)]).map((a) => Number(a.client_id))
  );
  const assignedClientsMap = new Map();
  explicitClientIds.forEach((cid) => {
    const c = clinicClientMap[cid];
    if (c) assignedClientsMap.set(cid, { id: c.id, name: c.name, diagnosis: c.diagnosis || '', school: c.school || '', directAssignment: true });
  });

  let supervisingBcba = null;
  if (prof.supervising_bcba_id && clinicUserMap[Number(prof.supervising_bcba_id)]) {
    const supU = clinicUserMap[Number(prof.supervising_bcba_id)];
    const supP = getOrCreateStaffProfileRow(supU);
    const supComp = computeStaffCompliance(supP, [], compCfg, asOfDate);
    supervisingBcba = {
      id: supU.id,
      name: supU.name,
      role: supU.role,
      job_title: supP.job_title || 'Board Certified Behavior Analyst',
      compliance_status: supComp.overall_status,
      compliance_label: supComp.overall_label
    };
  }

  const supervisees = [];
  if (userRow.role === 'BCBA' || prof.role_template === 'BCBA') {
    clinicUsers.filter((cu) => cu.role === 'RBT' || cu.id !== userRow.id).forEach((cu) => {
      if (Number(cu.id) === Number(userRow.id)) return;
      const cp = getOrCreateStaffProfileRow(cu);
      if (cp && Number(cp.supervising_bcba_id) === Number(userRow.id)) {
        const cComp = computeStaffCompliance(cp, [], compCfg, asOfDate);
        const rbtClients = allAsgn
          .filter((a) => Number(a.user_id) === Number(cu.id) && clinicClientMap[Number(a.client_id)])
          .map((a) => clinicClientMap[Number(a.client_id)]);
        rbtClients.forEach((c) => {
          if (!assignedClientsMap.has(Number(c.id))) {
            assignedClientsMap.set(Number(c.id), { id: c.id, name: c.name, diagnosis: c.diagnosis || '', school: c.school || '', directAssignment: false });
          }
        });
        supervisees.push({
          id: cu.id,
          name: cu.name,
          role: cu.role,
          job_title: cp.job_title || 'Registered Behavior Technician',
          employment_status: cp.employment_status || 'Active',
          compliance_status: cComp.overall_status,
          compliance_label: cComp.overall_label,
          cert_expiration_date: cp.cert_expiration_date || '',
          assigned_clients_count: rbtClients.length
        });
      }
    });
    if (!assignedClientsMap.size) {
      clinicClients.forEach((c) => {
        assignedClientsMap.set(Number(c.id), { id: c.id, name: c.name, diagnosis: c.diagnosis || '', school: c.school || '', directAssignment: false });
      });
    }
  }

  const monthPrefix = getLocalDate().slice(0, 7);
  const myMonthSessions = all('SELECT * FROM sessions WHERE user_id=? AND start LIKE ?', Number(userRow.id), `${monthPrefix}%`).filter((s) => Boolean(s.end));
  const myDirectMin = myMonthSessions.reduce((sum, s) => sum + ((Number(s.units) || 0) * 15), 0);
  const mySupMin = userRow.role === 'RBT'
    ? all('SELECT minutes FROM supervision_logs WHERE rbt_id=? AND ts LIKE ?', Number(userRow.id), `${monthPrefix}%`).reduce((sum, s) => sum + (Number(s.minutes) || 0), 0)
    : all('SELECT minutes FROM supervision_logs WHERE bcba_id=? AND ts LIKE ?', Number(userRow.id), `${monthPrefix}%`).reduce((sum, s) => sum + (Number(s.minutes) || 0), 0);
  const supPct = myDirectMin > 0 ? Math.round((mySupMin / myDirectMin) * 100) : (userRow.role === 'RBT' ? 0 : 100);

  const allowFullSecrets = isPrivileged || isSelf;
  const trainings = parse(prof.required_trainings_json);
  const auditHistory = includeAudit && (isPrivileged || isSupervisor || isSelf)
    ? all('SELECT id,ts,user_name,user_role,action,details FROM audit_logs ORDER BY id DESC')
        .filter((l) => (l.entity_type === 'staff_profile' || l.entity_type === 'staff_document' || String(l.action || '').startsWith('STAFF_') || String(l.action || '') === 'ASSIGNMENT_COMPATIBILITY_OVERRIDE') && Number(l.entity_id) === Number(userRow.id))
        .slice(0, 20)
    : [];

  return {
    id: Number(userRow.id),
    user_id: Number(userRow.id),
    profile_id: Number(prof.id),
    clinic_id: uClinic,
    name: userRow.name,
    email: userRow.email,
    role: userRow.role,
    staff_code: prof.staff_code || `STF-${String(userRow.id).padStart(3, '0')}`,
    job_title: prof.job_title || (STAFF_ROLE_TEMPLATES[prof.role_template] && STAFF_ROLE_TEMPLATES[prof.role_template].job_title) || userRow.role,
    role_template: prof.role_template || defaultRoleTemplateForUser(userRow),
    phone: prof.phone || '',
    employment_status: prof.employment_status || 'Active',
    employment_type: prof.employment_type || 'Full-Time',
    hire_date: prof.hire_date || '',
    work_locations: prof.work_locations || 'Clinic',
    credential_type: prof.credential_type || '',
    issuing_org: prof.issuing_org || 'BACB',
    cert_number_masked: maskSensitiveCode(prof.cert_number, false),
    cert_number: allowFullSecrets ? (prof.cert_number || '') : maskSensitiveCode(prof.cert_number, false),
    has_cert_number: Boolean(prof.cert_number),
    cert_status: prof.cert_status || 'pending_verification',
    cert_issue_date: prof.cert_issue_date || '',
    cert_expiration_date: prof.cert_expiration_date || '',
    state_license_number: allowFullSecrets ? (prof.state_license_number || '') : maskSensitiveCode(prof.state_license_number, false),
    state_license_state: prof.state_license_state || '',
    state_license_expiration: prof.state_license_expiration || '',
    cpr_status: prof.cpr_status || 'pending_verification',
    cpr_expiration_date: prof.cpr_expiration_date || '',
    background_status: prof.background_status || 'pending_verification',
    background_verified_date: prof.background_verified_date || '',
    competency_status: prof.competency_status || 'pending_verification',
    competency_date: prof.competency_date || '',
    required_trainings: Array.isArray(trainings) ? trainings : [],
    npi_number: allowFullSecrets ? (prof.npi_number || '') : maskSensitiveCode(prof.npi_number, false),
    payer_enrollment_status: prof.payer_enrollment_status || 'not_required',
    payer_enrollment_effective_date: prof.payer_enrollment_effective_date || '',
    payer_notes: prof.payer_notes || '',
    supervising_bcba_id: prof.supervising_bcba_id ? Number(prof.supervising_bcba_id) : null,
    supervising_bcba: supervisingBcba,
    supervisees,
    assigned_clients: Array.from(assignedClientsMap.values()),
    assigned_clients_count: assignedClientsMap.size,
    primary_service_code: prof.primary_service_code || (userRow.role === 'BCBA' ? '97155' : '97153'),
    approved_service_codes: prof.approved_service_codes || (userRow.role === 'BCBA' ? '97151, 97155, 97156' : '97153'),
    supervision_requirement_pct: Number(prof.supervision_requirement_pct) || 0,
    supervision_requirement_note: prof.supervision_requirement_note || '',
    caseload_capacity: Number(prof.caseload_capacity) || 0,
    supervision_mtd: {
      directHours: +(myDirectMin / 60).toFixed(1),
      supervisionHours: +(mySupMin / 60).toFixed(1),
      supPct,
      compliant: userRow.role !== 'RBT' || myDirectMin === 0 || supPct >= (Number(prof.supervision_requirement_pct) || 5)
    },
    availability: summarizeAvailabilityForProfile(schedCfg, userRow.id),
    compliance_status: compliance.overall_status,
    compliance_label: compliance.overall_label,
    compliance_items: compliance.items,
    payer_compliance: compliance.payer_item,
    next_expiration_date: compliance.next_expiration_date,
    documents: compliance.documents.map((d) => ({
      ...d,
      has_file: Boolean(d.file_data_url),
      file_data_url: includeAudit ? (d.file_data_url || '') : ''
    })),
    verified_by: prof.verified_by || '',
    verified_at: prof.verified_at || '',
    verification_note: prof.verification_note || '',
    updated_by: prof.updated_by || '',
    updated_at: prof.updated_at || '',
    audit_history: auditHistory,
    can_edit: isPrivileged || isSupervisor,
    can_verify: isPrivileged || isSupervisor,
    can_manage_hr_docs: isPrivileged
  };
}

function buildAgencyComplianceDashboard(viewer, clinicId) {
  const uClinic = Number(clinicId) || 1;
  const isSuper = viewer && viewer.role === 'SUPER_ADMIN';
  const compCfg = getComplianceConfig(uClinic);
  const staffRows = all('SELECT id,name,email,role,clinic_id,created_at FROM users')
    .filter((usr) => ['RBT', 'BCBA', 'OWNER', 'ADMIN'].includes(usr.role) && (isSuper || (Number(usr.clinic_id) || 1) === uClinic));

  const profiles = staffRows.map((usr) => hydrateStaffProfile(viewer, usr, { includeAudit: false, includeDocuments: true }));
  const counts = {
    total: profiles.length,
    active_verified: 0,
    expiring_soon: 0,
    expired: 0,
    pending_verification: 0,
    missing: 0
  };
  const alerts = [];

  profiles.forEach((p) => {
    if (counts[p.compliance_status] !== undefined) counts[p.compliance_status]++;
    (p.compliance_items || []).forEach((it) => {
      if (['expired', 'expiring_soon', 'pending_verification', 'missing'].includes(it.status)) {
        alerts.push({
          user_id: p.user_id,
          staff_name: p.name,
          role: p.role,
          role_template: p.role_template,
          work_locations: p.work_locations,
          item_key: it.key,
          item_label: it.label,
          category: it.category,
          status: it.status,
          status_label: it.statusLabel,
          expiration_date: it.expirationDate,
          days_left: it.daysLeft,
          reminder_bucket: it.reminderBucket,
          verified_by: p.verified_by,
          verified_at: p.verified_at
        });
      }
    });
    if (p.payer_compliance && ['expired', 'pending_verification', 'missing'].includes(p.payer_compliance.status)) {
      alerts.push({
        user_id: p.user_id,
        staff_name: p.name,
        role: p.role,
        role_template: p.role_template,
        work_locations: p.work_locations,
        item_key: 'payer_enrollment',
        item_label: 'Payer Enrollment / Credentialing',
        category: 'payer',
        status: p.payer_compliance.status,
        status_label: p.payer_compliance.statusLabel,
        expiration_date: '',
        days_left: null,
        reminder_bucket: null,
        verified_by: p.verified_by,
        verified_at: p.verified_at
      });
    }
  });

  const sevRank = { expired: 0, missing: 1, expiring_soon: 2, pending_verification: 3 };
  alerts.sort((a, b) => {
    const rA = sevRank[a.status] ?? 9;
    const rB = sevRank[b.status] ?? 9;
    if (rA !== rB) return rA - rB;
    return (a.days_left ?? 9999) - (b.days_left ?? 9999);
  });

  return {
    config: compCfg,
    summary: counts,
    alerts,
    profiles
  };
}

function evaluateAssignmentCompatibility({ clientId, staffId, bcbaId = null, serviceDate = '', startTime = '09:00', endTime = '12:00', setting = 'Clinic', serviceCode = '', clinicId = 1, excludeApptIds = new Set() }) {
  const cid = Math.max(1, Number(clinicId) || 1);
  const compCfg = getComplianceConfig(cid);
  const rules = compCfg.compatibility_rules || DEFAULT_COMPLIANCE_CONFIG.compatibility_rules;
  const staff = get('SELECT * FROM users WHERE id=?', Number(staffId));
  if (!staff) {
    return { status: 'hard_stop', hardStops: [{ key: 'staff', message: 'Assigned clinician not found.' }], warnings: [], checks: [], disclaimer: '' };
  }
  const prof = getOrCreateStaffProfileRow(staff);
  const comp = computeStaffCompliance(prof, [], compCfg, serviceDate || getLocalDate());
  const effServiceCode = serviceCode || (staff.role === 'BCBA' ? '97155' : '97153');
  const checks = [];
  const hardStops = [];
  const warnings = [];

  const pushResult = (key, title, ok, detail, ruleKey = '') => {
    let severity = 'passed';
    if (!ok) {
      const configured = rules[ruleKey] || 'warning';
      severity = configured === 'hard_stop' ? 'hard_stop' : 'warning';
      if (severity === 'hard_stop') hardStops.push({ key, title, message: detail });
      else warnings.push({ key, title, message: detail });
    }
    checks.push({ key, title, status: severity, detail });
  };

  // 1. Role & qualifications
  const approvedCodes = String(prof.approved_service_codes || '').split(',').map((s) => s.trim()).filter(Boolean);
  const roleMatchesCode = !approvedCodes.length || approvedCodes.includes(effServiceCode) || (staff.role === 'BCBA' && ['97151', '97155', '97156', '97153'].includes(effServiceCode));
  const qualIssues = comp.items.filter((i) => i.category === 'qualification' && ['expired', 'missing'].includes(i.status));
  if (!roleMatchesCode) {
    pushResult('role_qualifications', 'Role & qualifications', false, `${staff.name} (${staff.role}) is not configured for service code ${effServiceCode} (approved: ${approvedCodes.join(', ') || 'None'}).`, 'role_service_mismatch');
  } else if (qualIssues.length) {
    pushResult('role_qualifications', 'Role & qualifications', false, `Qualification attention required: ${qualIssues.map((q) => `${q.label} (${q.statusLabel})`).join(', ')}.`, 'qualification_lapsed');
  } else {
    pushResult('role_qualifications', 'Role & qualifications', true, `${staff.role} role matches CPT ${effServiceCode}; CPR/First Aid & background clearance active.`);
  }

  // 2. Professional credential status as of service date
  const credItems = comp.items.filter((i) => i.category === 'credential');
  const expiredCreds = credItems.filter((i) => i.status === 'expired' || i.status === 'missing');
  const expiringCreds = credItems.filter((i) => i.status === 'expiring_soon' || i.status === 'pending_verification');
  if (expiredCreds.length) {
    pushResult('credential_status', 'Professional credential status', false, `${expiredCreds.map((c) => `${c.label}: ${c.statusLabel}`).join('; ')} on service date ${serviceDate || getLocalDate()}.`, 'credential_expired');
  } else if (expiringCreds.length) {
    pushResult('credential_status', 'Professional credential status', false, `${expiringCreds.map((c) => `${c.label}: ${c.statusLabel}`).join('; ')}.`, 'qualification_lapsed');
  } else {
    pushResult('credential_status', 'Professional credential status', true, `${prof.credential_type || staff.role} verified${prof.cert_expiration_date ? ` through ${prof.cert_expiration_date}` : ''}.`);
  }

  // 3. Payer enrollment status (tracked separate from professional certification)
  const payerSt = String(prof.payer_enrollment_status || 'not_required');
  if (prof.role_template !== 'ADMIN' && (payerSt === 'lapsed' || payerSt === 'pending_enrollment')) {
    pushResult('payer_status', 'Payer enrollment status', false, `Payer credentialing is ${payerSt === 'lapsed' ? 'lapsed' : 'pending enrollment'} (tracked separately from BACB certification).`, 'payer_not_enrolled');
  } else {
    pushResult('payer_status', 'Payer enrollment status', true, payerSt === 'enrolled_active' ? `Enrolled & active${prof.payer_enrollment_effective_date ? ` since ${prof.payer_enrollment_effective_date}` : ''}.` : 'Payer enrollment not required or verified.');
  }

  // 4. Supervision arrangement
  const needsSup = staff.role === 'RBT' || prof.role_template === 'BCaBA';
  const effSupId = Number(bcbaId || prof.supervising_bcba_id || 0);
  const supUser = effSupId ? get('SELECT * FROM users WHERE id=?', effSupId) : null;
  if (needsSup && !supUser) {
    pushResult('supervision_arrangement', 'Supervision arrangement', false, `No supervising BCBA linked to ${staff.name}. Assign a supervising BCBA on their Clinical Staff Profile.`, 'missing_supervisor');
  } else if (needsSup && supUser) {
    const supProf = getOrCreateStaffProfileRow(supUser);
    const supComp = computeStaffCompliance(supProf, [], compCfg, serviceDate || getLocalDate());
    const supExpired = supComp.items.some((i) => i.category === 'credential' && i.status === 'expired');
    if (supExpired) {
      pushResult('supervision_arrangement', 'Supervision arrangement', false, `Supervising BCBA ${supUser.name} has an expired credential.`, 'credential_expired');
    } else {
      pushResult('supervision_arrangement', 'Supervision arrangement', true, `Supervising BCBA: ${supUser.name} (credential status verified · ${prof.supervision_requirement_pct || 5}% monthly target).`);
    }
  } else {
    pushResult('supervision_arrangement', 'Supervision arrangement', true, 'Independent clinical supervisor (BCBA / leadership role).');
  }

  // 5. Availability & conflicts
  const schedCfg = getScheduleConfig(cid);
  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
  const sg = evaluateAppointmentSafeguards(
    { client_id: clientId, user_id: staff.id, date: serviceDate || getLocalDate(), start_time: startTime, end_time: endTime, setting, supervision_overlap: staff.role === 'BCBA' },
    existingAppts,
    schedCfg,
    null,
    excludeApptIds instanceof Set ? excludeApptIds : new Set()
  );
  if (!sg.ok) {
    checks.push({ key: 'availability_conflicts', title: 'Availability & conflicts', status: 'warning', detail: sg.conflicts.map((c) => c.message).join('; ') });
    warnings.push({ key: 'availability_conflicts', title: 'Availability & conflicts', message: sg.conflicts.map((c) => c.message).join('; ') });
  } else {
    checks.push({ key: 'availability_conflicts', title: 'Availability & conflicts', status: 'passed', detail: 'Within clinician availability with no blocking schedule conflict.' });
  }

  // 6. Authorization context
  const authSum = clientId ? computeClientAuthSummary(clientId) : { hasConfirmedAuth: false, remainingUnits: 0, totalAuthorizedUnits: 0 };
  const durMin = Math.max(0, (parseTimeToMin(endTime) ?? 720) - (parseTimeToMin(startTime) ?? 540));
  const estUnits = G.calcUnits(durMin);
  if (!authSum.hasConfirmedAuth) {
    pushResult('authorization_context', 'Authorization context', false, 'No confirmed payer authorization on file for this client.', 'auth_exhausted');
  } else if (authSum.remainingUnits < estUnits) {
    pushResult('authorization_context', 'Authorization context', false, `Remaining authorized units (${authSum.remainingUnits}) are below estimated session units (${estUnits}).`, 'auth_exhausted');
  } else {
    pushResult('authorization_context', 'Authorization context', true, `${authSum.remainingUnits} of ${authSum.totalAuthorizedUnits} authorized units remaining (~${estUnits} units for session).`);
  }

  const overall = hardStops.length ? 'hard_stop' : (warnings.length ? 'warning' : 'passed');
  return {
    status: overall,
    statusLabel: overall === 'passed' ? 'Assignment checks passed' : (overall === 'hard_stop' ? `${hardStops.length} hard stop(s) detected` : `${warnings.length} compatibility warning(s)`),
    hardStops,
    warnings,
    checks,
    disclaimer: 'Agency-configured eligibility checks are operational guides and should be validated against applicable state law, BACB rules, and payer contracts.'
  };
}

function upgradeExistingData() {
  enforceSuperAdminPolicy();
  if (PRODUCTION_MODE) {
    return;
  }
  const el = get('SELECT * FROM clients WHERE name=?', 'Eleanor');
  const le = get('SELECT * FROM clients WHERE name=?', 'Leon');
  if (el && !el.communication) {
    run('UPDATE clients SET communication=?, crisis_plan=? WHERE name=?',
      'Verbal (full sentences, needs 5s processing time)',
      '1. Provide visual countdown card\n2. Escort to calm sensory corner\n3. Do not block items or use physical restraint\n4. Re-introduce task using First/Then board',
      'Eleanor');
    run('UPDATE clients SET communication=?, crisis_plan=? WHERE name=?',
      'PECS Phase III & 2-word vocal requests ("train please")',
      '1. Offer deep pressure pillow\n2. Provide choice of 2 alternative preferred toys\n3. Maintain neutral facial tone',
      'Leon');
  }
  if (el && !get('SELECT COUNT(*) c FROM plans WHERE client_id=?', el.id).c) {
    const bipData = G.generatePlan({ child: 'Eleanor', behavior: 'Screaming', antecedents: ['Transition from preferred activity', 'Peer proximity / space'], reinforcers: ['LEGO', 'stickers', 'tablet time'] });
    run('INSERT INTO plans(client_id,behavior,data,status,approved_by) VALUES(?,?,?,?,?)',
      el.id, 'Screaming', JSON.stringify(bipData), 'approved', 'Dr. Dana Rivera, BCBA');
  }
  if (el && !get('SELECT COUNT(*) c FROM stories WHERE client_id=?', el.id).c) {
    const storySharedInput = { child: 'Eleanor', situation: 'Sharing the LEGO Table at School', challenge: 'Peers reaching near her LEGO castle', goal: 'Use my "My Space Please" card and take a deep breath', interest: 'LEGO builders', visuals: true };
    run('INSERT INTO stories(client_id,inputs,content,status,approved_by,token) VALUES(?,?,?,?,?,?)',
      el.id, JSON.stringify(storySharedInput), JSON.stringify(G.generateStory(storySharedInput)), 'shared', 'Dr. Dana Rivera, BCBA', 'demo-story-eleanor-lego');
    const storyDraftInput = { child: 'Eleanor', situation: 'When the School Fire Drill Bell Rings', challenge: 'Loud sudden alarm noise in hallway', goal: 'Put on my headphones and hold teacher\'s hand calmly', interest: 'Space rockets', visuals: true };
    run('INSERT INTO stories(client_id,inputs,content,status) VALUES(?,?,?,?)',
      el.id, JSON.stringify(storyDraftInput), JSON.stringify(G.generateStory(storyDraftInput)), 'draft');
  }
  if (el && le) {
    seedClinicalModules(el.id, le.id, 1, 2);
    // Normalize legacy generic demo domains in JS so SQLite, MemoryDB, and PostgreSQL behave identically
    const normGoalDomain = (cid, matcher, newDom, legacyCheck) => {
      all('SELECT id, title, domain FROM goals WHERE client_id=?', cid).forEach((g) => {
        if (matcher(String(g.title || '')) && legacyCheck(String(g.domain || ''))) {
          run('UPDATE goals SET domain=? WHERE id=?', newDom, g.id);
        }
      });
    };
    normGoalDomain(el.id, (t) => t === 'Following teacher directions', 'Listener Responding / Receptive', (d) => !d || d === 'DTT / Skill Acquisition');
    normGoalDomain(el.id, (t) => t === 'Waiting for a turn', 'Social / Peer Play', (d) => d === 'Social & Play Skills');
    normGoalDomain(el.id, (t) => t.startsWith('Requesting sensory break'), 'Replacement Behavior (FCT)', (d) => d.startsWith('Communication & Language'));
    normGoalDomain(le.id, (t) => t === 'Asking for help', 'Communication / Manding', (d) => d.startsWith('Communication & Language'));
    normGoalDomain(le.id, (t) => t.startsWith('Transitioning from train table'), 'Executive Functioning / Transitions', (d) => d === 'Emotional Regulation & Coping');
  }
  // Seed documented historical Progress Reports & Reassessment Updates for Eleanor (2 periods) and Leon (1 draft)
  if (el && !get('SELECT COUNT(*) c FROM reauth_reports WHERE client_id=?', el.id).c) {
    const todayIso = getLocalDate();
    const sixMoAgo = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
    const twelveMoAgo = new Date(Date.now() - 360 * 86400000).toISOString().slice(0, 10);
    const sixMoAhead = new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);
    const elGoals = all('SELECT * FROM goals WHERE client_id=?', el.id).map(goalProgress);
    const elAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', el.id);
    const elBehEv = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', el.id);
    const elBps = all('SELECT * FROM behavior_programs WHERE client_id=?', el.id).map((bp) => enrichBehaviorProgram(bp, elBehEv, elAbc));
    const elPlans = all('SELECT * FROM plans WHERE client_id=?', el.id).map((pl) => ({ ...pl, data: parse(pl.data) }));
    const elAuths = all('SELECT * FROM authorizations WHERE client_id=?', el.id);
    const elAssess = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', el.id);
    const elFind = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', el.id);

    const histDoc1 = G.buildReassessmentDocument({
      client: el,
      goals: elGoals.map((g) => ({ ...g, current: Math.max(g.baseline, Math.round((g.baseline + (g.current || g.baseline)) / 2)), status: 'active', mastery_met: false })),
      behaviorPrograms: elBps,
      behaviorEvents: elBehEv,
      abcLogs: elAbc,
      plans: elPlans,
      auths: elAuths,
      supervision: { supPct: 7 },
      assessments: elAssess,
      assessmentFindings: elFind,
      rbtNames: ['Sam Lee, RBT'],
      options: {
        reportDate: sixMoAgo,
        periodStart: twelveMoAgo,
        periodEnd: sixMoAgo,
        nextReviewDate: todayIso,
        assessmentTool: 'ABLLS-R',
        gender: 'Female',
        language: 'English',
        providerName: 'Dr. Dana Rivera, BCBA',
        providerCredentials: 'PhD, BCBA-D, LBA',
        rbtHoursPerWeek: 20,
        bcbaHoursPerMonth: 12,
        parentSessionsPerMonth: 2
      }
    });
    // Trim first historical report to 2 periods so the second report visually adds Period 3!
    if (histDoc1.assessment && Array.isArray(histDoc1.assessment.trackingPeriods)) {
      histDoc1.assessment.trackingPeriods = histDoc1.assessment.trackingPeriods.slice(0, 2);
      const pLast = histDoc1.assessment.trackingPeriods[histDoc1.assessment.trackingPeriods.length - 1];
      const pPrev = histDoc1.assessment.trackingPeriods[0];
      const sumP = (sc) => Object.values(sc || {}).reduce((a, b) => a + (Number(b) || 0), 0);
      histDoc1.metricsSnapshot.abllsTotalMastered = sumP(pLast && pLast.scores);
      histDoc1.metricsSnapshot.abllsGainSincePrior = Math.max(0, sumP(pLast && pLast.scores) - sumP(pPrev && pPrev.scores));
    }
    histDoc1.consent.bcbaDate = sixMoAgo;
    histDoc1.consent.rbt1Date = sixMoAgo;
    histDoc1.consent.caregiver1Date = sixMoAgo;

    const r1Ts = `${sixMoAgo}T16:30:00.000Z`;
    run(
      'INSERT INTO reauth_reports(client_id,clinic_id,report_type,title,report_date,period_start,period_end,next_review_date,assessment_tool,status,bcba_signed_by,bcba_signed_at,submitted_at,created_by,created_at,updated_at,version,data_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el.id, Number(el.clinic_id) || 1, 'progress_report',
      `6-Month Progress Report & Treatment Plan Update (${sixMoAgo})`,
      sixMoAgo, twelveMoAgo, sixMoAgo, todayIso, 'ABLLS-R', 'submitted',
      'Dr. Dana Rivera, BCBA', r1Ts, r1Ts, 'Dr. Dana Rivera, BCBA', r1Ts, r1Ts, 1,
      JSON.stringify(histDoc1)
    );

    const histDoc2 = G.buildReassessmentDocument({
      client: el,
      goals: elGoals.map((g, idx) => idx === 2 ? { ...g, status: 'mastered', mastery_met: true, current: 90 } : g),
      behaviorPrograms: elBps,
      behaviorEvents: elBehEv,
      abcLogs: elAbc,
      plans: elPlans,
      auths: elAuths,
      supervision: { supPct: 8 },
      assessments: elAssess,
      assessmentFindings: elFind,
      priorReports: [{ data: histDoc1 }],
      rbtNames: ['Sam Lee, RBT'],
      options: {
        reportDate: todayIso,
        periodStart: sixMoAgo,
        periodEnd: todayIso,
        nextReviewDate: sixMoAhead,
        assessmentTool: 'ABLLS-R',
        gender: 'Female',
        language: 'English',
        providerName: 'Dr. Dana Rivera, BCBA',
        providerCredentials: 'PhD, BCBA-D, LBA',
        rbtHoursPerWeek: 20,
        bcbaHoursPerMonth: 12,
        parentSessionsPerMonth: 2
      }
    });
    histDoc2.consent.bcbaDate = todayIso;
    const r2Ts = new Date(Date.now() - 86400000).toISOString();
    run(
      'INSERT INTO reauth_reports(client_id,clinic_id,report_type,title,report_date,period_start,period_end,next_review_date,assessment_tool,status,bcba_signed_by,bcba_signed_at,submitted_at,created_by,created_at,updated_at,version,data_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      el.id, Number(el.clinic_id) || 1, 'reassessment_update',
      `ABA Services Reassessment & Treatment Plan Update (${todayIso})`,
      todayIso, sixMoAgo, todayIso, sixMoAhead, 'ABLLS-R', 'signed',
      'Dr. Dana Rivera, BCBA', r2Ts, '', 'Dr. Dana Rivera, BCBA', r2Ts, r2Ts, 2,
      JSON.stringify(histDoc2)
    );
  }
  if (le && !get('SELECT COUNT(*) c FROM reauth_reports WHERE client_id=?', le.id).c) {
    const todayIso = getLocalDate();
    const sixMoAgo = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
    const sixMoAhead = new Date(Date.now() + 180 * 86400000).toISOString().slice(0, 10);
    const leGoals = all('SELECT * FROM goals WHERE client_id=?', le.id).map(goalProgress);
    const leAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', le.id);
    const leBehEv = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', le.id);
    const leBps = all('SELECT * FROM behavior_programs WHERE client_id=?', le.id).map((bp) => enrichBehaviorProgram(bp, leBehEv, leAbc));
    const lePlans = all('SELECT * FROM plans WHERE client_id=?', le.id).map((pl) => ({ ...pl, data: parse(pl.data) }));
    const leAuths = all('SELECT * FROM authorizations WHERE client_id=?', le.id);
    const leAssess = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', le.id);
    const leFind = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', le.id);
    const leDoc = G.buildReassessmentDocument({
      client: le,
      goals: leGoals,
      behaviorPrograms: leBps,
      behaviorEvents: leBehEv,
      abcLogs: leAbc,
      plans: lePlans,
      auths: leAuths,
      supervision: { supPct: 6 },
      assessments: leAssess,
      assessmentFindings: leFind,
      rbtNames: ['Sam Lee, RBT'],
      options: {
        reportDate: todayIso,
        periodStart: sixMoAgo,
        periodEnd: todayIso,
        nextReviewDate: sixMoAhead,
        assessmentTool: 'ABLLS-R',
        gender: 'Male',
        language: 'English',
        providerName: 'Dr. Dana Rivera, BCBA',
        providerCredentials: 'PhD, BCBA-D, LBA',
        rbtHoursPerWeek: 15,
        bcbaHoursPerMonth: 8,
        parentSessionsPerMonth: 2
      }
    });
    const ts = new Date().toISOString();
    run(
      'INSERT INTO reauth_reports(client_id,clinic_id,report_type,title,report_date,period_start,period_end,next_review_date,assessment_tool,status,bcba_signed_by,bcba_signed_at,submitted_at,created_by,created_at,updated_at,version,data_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      le.id, Number(le.clinic_id) || 1, 'reassessment_update',
      `ABA Services Reassessment & Treatment Plan Update (${todayIso})`,
      todayIso, sixMoAgo, todayIso, sixMoAhead, 'ABLLS-R', 'draft',
      '', '', '', 'Dr. Dana Rivera, BCBA', ts, ts, 1,
      JSON.stringify(leDoc)
    );
  }
  const existingBps = all('SELECT * FROM behavior_programs');
  existingBps.forEach((bp) => {
    const parsedHist = parse(bp.version_history_json);
    if (!bp.onset_criteria || !Array.isArray(parsedHist) || !parsedHist.length) {
      const seedTs = bp.updated_at || new Date(Date.now() - 5 * 86400000).toISOString();
      const isScream = /scream/i.test(bp.name || '');
      const isRefusal = /refus|table/i.test(bp.name || '');
      const onset = bp.onset_criteria || (isScream
        ? 'Begins immediately when vocalization exceeds conversational volume for ≥ 3 consecutive seconds.'
        : isRefusal
          ? 'Begins when client slides hips off seat, turns torso >90° away, or sweeps materials >12 in away within 5s of task presentation.'
          : 'Begins after 5 consecutive seconds of audible crying or protest following denied/removed tangible.');
      const offset = bp.offset_criteria || (isScream
        ? 'Ends after 5 consecutive seconds of calm vocal tone or silence.'
        : isRefusal
          ? 'Ends when client is seated upright facing materials and complies with a 1-step direction for 10 seconds.'
          : 'Ends after 10 consecutive seconds of calm breathing and absence of vocal protest.');
      const ex = bp.examples || (isScream
        ? 'High-pitched yelling when presented with clean-up cue; screaming "NO!" while covering ears during transitions.'
        : isRefusal
          ? 'Pushing flashcards onto floor when asked to match; sliding under table when worksheet is presented.'
          : 'Crying and dropping to knees when train set timer rings; sobbing when peer holds preferred toy.');
      const nonEx = bp.non_examples || (isScream
        ? 'Laughing or cheering loudly during gross-motor tag or sensory gym play; crying due to physical injury.'
        : isRefusal
          ? 'Standing up to retrieve a dropped pencil; walking to visual schedule when prompted by RBT.'
          : 'Brief (<3s) sigh when turn ends; crying after bumping knee on gym mat.');
      const bData = bp.baseline_data || (isScream ? '4.2 episodes/hr across 3 baseline sessions' : isRefusal ? '40% of 15-min partial intervals (4/10)' : 'Avg 145s per episode');
      const bRate = bp.baseline_rate || (isScream ? 4.2 : isRefusal ? 40 : 145);
      const tRate = bp.target_rate || (isScream ? 0.5 : isRefusal ? 10 : 20);
      const redGoal = bp.reduction_goal || (isScream
        ? 'Decrease screaming / vocal protest from 4.2/hr baseline to ≤ 0.5/hr across settings.'
        : isRefusal
          ? 'Decrease task refusal to ≤ 10% of 15-minute partial intervals during tabletop instruction.'
          : 'Reduce average crying episode duration from 145s to ≤ 20s per occurrence.');
      const repGoal = bp.replacement_skill_goal || (isScream
        ? 'Independently exchange "Break Please" or "2 More Minutes" FCT card on ≥ 85% of transition opportunities.'
        : isRefusal
          ? 'Use "Help Please" or "First/Then" choice board independently on ≥ 80% of difficult task presentations.'
          : 'Exchange PECS "My Turn Please" or "Wait" card and tolerate 2-minute visual timer on ≥ 80% of opportunities.');
      const mastCrit = bp.mastery_criteria || (isScream
        ? '≤ 0.5 episodes/hr across 3 consecutive sessions across 2 settings with 0 severe episodes'
        : isRefusal
          ? '≤ 10% of intervals across 4 consecutive sessions'
          : 'Average duration ≤ 20s across 3 consecutive sessions');
      const histJson = Array.isArray(parsedHist) && parsedHist.length
        ? bp.version_history_json
        : JSON.stringify(buildInitialBehaviorHistory({ ...bp, updated_at: seedTs }));
      run(
        'UPDATE behavior_programs SET onset_criteria=?,offset_criteria=?,examples=?,non_examples=?,baseline_data=?,baseline_rate=?,target_rate=?,reduction_goal=?,replacement_skill_goal=?,mastery_criteria=?,version=?,version_history_json=?,updated_at=?,updated_by=? WHERE id=?',
        onset, offset, ex, nonEx, bData, bRate, tRate, redGoal, repGoal, mastCrit, bp.version || 1, histJson, seedTs, bp.updated_by || 'Dr. Dana Rivera, BCBA', bp.id
      );
    }
    const curMethods = parse(bp.measurement_methods_json);
    const isElScream = el && Number(bp.client_id) === Number(el.id) && /scream/i.test(bp.name || '');
    if (!Array.isArray(curMethods) || !curMethods.length || (isElScream && curMethods.length === 1)) {
      const methods = isElScream
        ? buildDefaultScreamMultiMethods()
        : G.validateAndNormalizeMeasurementMethods(null, bp, { strictValidation: false }).methods;
      run('UPDATE behavior_programs SET measurement_methods_json=? WHERE id=?', JSON.stringify(methods), bp.id);
    }
  });
  if (!get("SELECT id FROM users WHERE email='owner@eba.test'")) {
    run('INSERT INTO users(name,email,pw,role,clinic_id) VALUES(?,?,?,?,?)', 'Sarah Jenkins', 'owner@eba.test', hash('password'), 'OWNER', 1);
  }
  if (!get("SELECT id FROM users WHERE email='admin@eba.test'")) {
    run('INSERT INTO users(name,email,pw,role,clinic_id) VALUES(?,?,?,?,?)', 'Marcus Vance', 'admin@eba.test', hash('password'), 'ADMIN', 1);
  }
  enforceSuperAdminPolicy();
  // Backfill firebase_uid & created_at on existing users
  all('SELECT * FROM users').forEach((usr) => {
    if (!usr.firebase_uid) {
      run('UPDATE users SET firebase_uid=?, created_at=? WHERE id=?', FB.generateFirebaseUid(usr.email), usr.created_at || new Date().toISOString(), usr.id);
    }
  });
  // Backfill observed_at, recorded_at, start_ts, end_ts, original_value_json, edit_history_json on behavior_events
  all('SELECT * FROM behavior_events').forEach((ev) => {
    if (!ev.observed_at || !ev.recorded_at || !ev.original_value_json) {
      const obsAt = ev.observed_at || ev.ts || new Date().toISOString();
      const recAt = ev.recorded_at || ev.ts || obsAt;
      const durSec = Number(ev.duration_sec) || 0;
      const startTs = ev.start_ts || (durSec > 0 ? new Date(new Date(obsAt).getTime() - durSec * 1000).toISOString() : obsAt);
      const endTs = ev.end_ts || (durSec > 0 ? obsAt : '');
      const origSnap = ev.original_value_json || JSON.stringify({
        behavior_name: ev.behavior_name,
        measurement_type: ev.measurement_type || 'frequency',
        count: Number(ev.count) || 1,
        duration_sec: durSec,
        latency_sec: Number(ev.latency_sec) || 0,
        irt_sec: Number(ev.irt_sec) || 0,
        interval_total: Number(ev.interval_total) || 0,
        interval_occurred: Number(ev.interval_occurred) || 0,
        intensity: ev.intensity || 'Moderate',
        notes: ev.notes || '',
        start_ts: startTs,
        end_ts: endTs,
        observed_at: obsAt,
        recorded_at: recAt
      });
      run(
        'UPDATE behavior_events SET start_ts=?, end_ts=?, observed_at=?, recorded_at=?, original_value_json=?, edit_history_json=? WHERE id=?',
        startTs, endTs, obsAt, recAt, origSnap, ev.edit_history_json || '[]', ev.id
      );
    }
  });
  // Backfill observed_at, recorded_at, original_value_json on abc_logs
  all('SELECT * FROM abc_logs').forEach((a) => {
    if (!a.observed_at || !a.recorded_at || !a.original_value_json) {
      const obsAt = a.observed_at || a.ts || new Date().toISOString();
      const recAt = a.recorded_at || a.ts || obsAt;
      const durSec = Number(a.duration_sec) || 0;
      const startTs = a.start_ts || (durSec > 0 ? new Date(new Date(obsAt).getTime() - durSec * 1000).toISOString() : obsAt);
      const endTs = a.end_ts || (durSec > 0 ? obsAt : '');
      const origSnap = a.original_value_json || JSON.stringify({
        antecedent: a.antecedent,
        behavior: a.behavior,
        consequence: a.consequence,
        perceived_function: a.perceived_function,
        intensity: a.intensity,
        duration_sec: durSec,
        notes: a.notes || '',
        observed_at: obsAt,
        recorded_at: recAt
      });
      run(
        'UPDATE abc_logs SET start_ts=?, end_ts=?, observed_at=?, recorded_at=?, original_value_json=?, edit_history_json=? WHERE id=?',
        startTs, endTs, obsAt, recAt, origSnap, a.edit_history_json || '[]', a.id
      );
    }
  });
  // Seed session_events for existing sessions if session_events is empty
  if (!get('SELECT COUNT(*) c FROM session_events').c) {
    const userMap = Object.fromEntries(all('SELECT * FROM users').map((u) => [u.id, u.name]));
    all('SELECT * FROM sessions').forEach((s) => {
      const staffName = userMap[s.user_id] || 'Sam Lee, RBT';
      const durMin = (Number(s.units) || 8) * 15;
      const endIso = s.end || new Date().toISOString();
      const startIso = (s.start && s.start !== s.end)
        ? s.start
        : new Date(new Date(endIso).getTime() - durMin * 60000).toISOString();
      const startPayload = JSON.stringify({ session_id: s.id, status: 'started', start_ts: startIso, observed_at: startIso, recorded_at: startIso });
      run(
        'INSERT INTO session_events(client_id,session_id,event_type,ref_entity_type,ref_entity_id,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,value_json,original_value_json,edit_history_json,user_id,user_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        s.client_id, s.id, 'SESSION_START', 'session', s.id, 'Session Started', startIso, startIso, 0, startIso, startIso, startPayload, startPayload, '[]', s.user_id, staffName
      );
      all('SELECT * FROM behavior_events WHERE session_id=?', s.id).forEach((ev) => {
        const isDur = ev.measurement_type === 'duration' || Number(ev.duration_sec) > 0;
        const evType = isDur ? 'DURATION_EPISODE' : 'BEHAVIOR_EVENT';
        const valJson = ev.original_value_json || JSON.stringify({ behavior_name: ev.behavior_name, count: ev.count, duration_sec: ev.duration_sec });
        run(
          'INSERT INTO session_events(client_id,session_id,event_type,ref_entity_type,ref_entity_id,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,value_json,original_value_json,edit_history_json,user_id,user_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          s.client_id, s.id, evType, 'behavior_event', ev.id, `${ev.behavior_name} (${ev.measurement_type})`,
          ev.start_ts || ev.ts, ev.end_ts || ev.ts, Number(ev.duration_sec) || 0, ev.observed_at || ev.ts, ev.recorded_at || ev.ts,
          valJson, valJson, ev.edit_history_json || '[]', ev.user_id || s.user_id, userMap[ev.user_id || s.user_id] || staffName
        );
      });
      if (s.end) {
        const durSec = Math.max(60, Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 1000));
        const endPayload = JSON.stringify({ session_id: s.id, status: 'ended', units: s.units, start_ts: startIso, end_ts: endIso, duration_sec: durSec });
        run(
          'INSERT INTO session_events(client_id,session_id,event_type,ref_entity_type,ref_entity_id,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,value_json,original_value_json,edit_history_json,user_id,user_name) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          s.client_id, s.id, 'SESSION_END', 'session', s.id, `Session Ended (${s.units || 0} units)`, startIso, endIso, durSec, endIso, endIso, endPayload, endPayload, '[]', s.user_id, staffName
        );
      }
    });
  }
  if (!get("SELECT COUNT(*) c FROM leads").c) {
    const tLead1 = new Date(Date.now() - 4 * 3600000).toISOString();
    const tLead2 = new Date(Date.now() - 26 * 3600000).toISOString();
    run('INSERT INTO leads(name, email, phone, clinic_name, caseload_size, current_software, message, status, notes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'Dr. Amanda Vance, BCBA-D', 'avance@horizonaba.org', '(555) 382-9901', 'Horizon Pediatric Autism Center', '25-50', 'MeasurePM',
      'MeasurePM is causing offline sync dropouts during clinic sessions. Our 4 BCBAs are losing 5 hours a week typing 15-page re-authorizations in Word. We want to see your 1-click re-auth packet and kid mode in action.',
      'new', 'High priority prospect. Practice has 32 active pediatric clients.', tLead1);
    run('INSERT INTO leads(name, email, phone, clinic_name, caseload_size, current_software, message, status, notes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
      'Robert Chen, M.S., BCBA', 'rchen@blueskybehavioral.com', '(555) 749-2234', 'Blue Sky Behavioral Health', '50-100', 'CentralReach',
      'Our RBTs are burning out collecting data in CentralReach. We need a modern tablet-first system with built-in BACB 5% supervision tracking and clean CPT unit billing.',
      'demo_scheduled', 'Scheduled live zoom walkthrough for Thursday at 2 PM EST.', tLead2);
  }
  const existingModels = all('SELECT name FROM facility_models');
  const existingModelNames = new Set(existingModels.map((m) => m.name));
  const nowModelStr = new Date().toISOString();
  (G.DEFAULT_FACILITY_MODELS || []).forEach((preset) => {
    if (!existingModelNames.has(preset.name)) {
      run(
        'INSERT INTO facility_models(name, subtitle, is_default, config_json, updated_at) VALUES(?,?,?,?,?)',
        preset.name,
        preset.subtitle,
        preset.is_default ? 1 : 0,
        JSON.stringify(preset.config),
        nowModelStr
      );
    }
  });
  if (!get("SELECT COUNT(*) c FROM facility_signups").c) {
    const initialSignups = [
      ['Eleanor Carter', 8, 'ASD (F84.0)', 'Focused', 20, 'Sample Commercial PPO #A123', 'Afternoon Cohort (1–5 PM)', 'Sensory Gym NET + Climbing Wall Regulation', 'committed', 1, 'Transitioning from school/home to center-based DTT + sensory gym'],
      ['Leon Okafor', 8, 'ASD (F84.0)', 'Comprehensive', 32, 'Sample Commercial PPO #B456', 'Morning Cohort (8:30 AM–12:30 PM)', 'Vestibular Swing Rig & Deep Pressure Circuit', 'committed', 1, 'High vestibular/proprioceptive seeker; 480 units authorized'],
      ['Maya Lin', 4, 'ASD (F84.0)', 'Comprehensive', 35, 'Aetna Behavioral Health (Synthetic)', 'Morning Cohort (8:30 AM–12:30 PM)', 'Early Intensive Gross-Motor & Crash Pit Track', 'committed', 1, 'Signed intake packet; 97151 assessment completed'],
      ['Liam Navarro', 6, 'ASD (F84.0)', 'Comprehensive', 30, 'BlueCross Pediatric ABA (Synthetic)', 'Morning Cohort (8:30 AM–12:30 PM)', 'Climbing Wall, Trampoline & FCT Transitions', 'committed', 1, 'Parent requested center + gym for peer generalization'],
      ['Sophia Rossi', 5, 'ASD (F84.0)', 'Focused', 18, 'United Optum Behavioral (Synthetic)', 'Afternoon Cohort (1–5 PM)', 'Tactile Sensory Wall & Balance Beam Circuit', 'committed', 1, 'Authorized for 18 hrs/wk 97153 + 2 hrs/wk 97158 gym group'],
      ['Noah Washington', 7, 'ASD (F84.0)', 'Focused', 20, 'Cigna Evernorth (Synthetic)', 'Afternoon Cohort (1–5 PM)', 'Proprioceptive Heavy-Work & Peer Cooperative Play', 'committed', 1, 'Transferring from home-only provider for gym facility access'],
      ['Ethan Brooks', 4, 'ASD (F84.0)', 'Comprehensive', 32, 'Anthem Commercial (Synthetic)', 'Morning Cohort (8:30 AM–12:30 PM)', 'Full Vestibular & Snoezelen Regulation Track', 'committed', 1, 'Early learner cohort; starting Day 1 of clinic opening'],
      ['Chloe Kim', 9, 'ASD (F84.0)', 'Gym Group', 8, 'BlueCross Pediatric ABA (Synthetic)', 'After-School Gym Group (4–6 PM)', 'Social Skills & Adaptive Fitness Gym Club (97158)', 'committed', 1, 'Enrolled in after-school peer social + gross motor group'],
      ['Aria Patel', 5, 'ASD (F84.0)', 'Comprehensive', 30, 'Aetna Behavioral Health (Synthetic)', 'Morning Cohort (8:30 AM–12:30 PM)', 'Vestibular Swing & Early Manding NET', 'auth_pending', 2, '97151 initial assessment completed; payer auth expected Month 2'],
      ['Lucas Rivera', 6, 'ASD (F84.0)', 'Focused', 18, 'United Optum Behavioral (Synthetic)', 'Afternoon Cohort (1–5 PM)', 'Rock Wall & Obstacle Course Motor Planning', 'auth_pending', 2, 'Waitlist deposit paid; onboarding Month 2'],
      ['Zoe Mercer', 4, 'ASD (F84.0)', 'Comprehensive', 34, 'Cigna Evernorth (Synthetic)', 'Morning Cohort (8:30 AM–12:30 PM)', 'Early Intensive DTT + Sensory Gym', 'waitlist', 3, 'Pediatrician referral; scheduled for Month 3 cohort'],
      ['Caleb Sterling', 8, 'ASD (F84.0)', 'Gym Group', 10, 'Private Pay + Out-of-Network', 'After-School Gym Group (4–6 PM)', 'Adaptive Gym & Peer Executive Function Group', 'waitlist', 3, 'Signed up for adaptive gym + social group track']
    ];
    initialSignups.forEach((row) => {
      run(
        'INSERT INTO facility_signups(child_name, age, diagnosis, tier, weekly_hours, payer, cohort, gym_track, enrollment_status, target_month, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        ...row
      );
    });
  }
  if (!get("SELECT COUNT(*) c FROM clinic_licenses").c) {
    const todayStr = getLocalDate();
    const nextYearStr = getLocalDate(new Date(Date.now() + 365 * 86400e3));
    const nowIso = new Date().toISOString();

    const kPrimary = makeLicenseKey({ tier: 'growth', maxClients: 40, maxSeats: 20, expiresAt: nextYearStr });
    run(
      'INSERT INTO clinic_licenses(clinic_name, contact_name, contact_email, tier, status, license_key, base_fee, max_clients, per_client_fee, max_seats, per_seat_fee, billing_cycle, is_primary, issued_at, expires_at, msa_signed_by, msa_signed_at, baa_signed_by, baa_signed_at, eula_accepted_by, eula_accepted_at, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      'Effective Behavioral Approach — Flagship Clinic',
      'Sarah Jenkins',
      'owner@eba.test',
      'growth',
      'active',
      kPrimary,
      599,
      40,
      15,
      20,
      24,
      'annual',
      1,
      todayStr,
      nextYearStr,
      'Sarah Jenkins, Practice CEO',
      nowIso,
      'Sarah Jenkins, Practice CEO',
      nowIso,
      'Sarah Jenkins, Practice CEO',
      nowIso,
      'Primary flagship clinic tenant license. Hybrid Base + 40 Client Cap + 20 Clinician Seat Cap.'
    );

    const kEnt = makeLicenseKey({ tier: 'enterprise', maxClients: 100, maxSeats: 50, expiresAt: nextYearStr });
    run(
      'INSERT INTO clinic_licenses(clinic_name, contact_name, contact_email, tier, status, license_key, base_fee, max_clients, per_client_fee, max_seats, per_seat_fee, billing_cycle, is_primary, issued_at, expires_at, msa_signed_by, msa_signed_at, baa_signed_by, baa_signed_at, eula_accepted_by, eula_accepted_at, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      'Bright Horizons Pediatric ABA',
      'Dr. Dana Rivera, BCBA-D',
      'drivera@brighthorizonsaba.org',
      'enterprise',
      'active',
      kEnt,
      1199,
      100,
      12,
      50,
      19,
      'annual',
      0,
      todayStr,
      nextYearStr,
      'Dr. Dana Rivera, Clinical Director',
      nowIso,
      'Dr. Dana Rivera, Clinical Director',
      nowIso,
      'Dr. Dana Rivera, Clinical Director',
      nowIso,
      'Multi-site enterprise customer switched from MeasurePM. Full MSA, HIPAA BAA & EULA executed.'
    );

    const kStarter = makeLicenseKey({ tier: 'starter', maxClients: 15, maxSeats: 8, expiresAt: nextYearStr });
    run(
      'INSERT INTO clinic_licenses(clinic_name, contact_name, contact_email, tier, status, license_key, base_fee, max_clients, per_client_fee, max_seats, per_seat_fee, billing_cycle, is_primary, issued_at, expires_at, msa_signed_by, msa_signed_at, baa_signed_by, baa_signed_at, eula_accepted_by, eula_accepted_at, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      'Pediatric Steps Therapy Collective',
      'Marcus Vance, M.S.',
      'mvance@pediatricsteps.org',
      'starter',
      'pending_agreement',
      kStarter,
      299,
      15,
      18,
      8,
      29,
      'monthly',
      0,
      todayStr,
      nextYearStr,
      'Marcus Vance, Operations Director',
      nowIso,
      '',
      '',
      '',
      '',
      'MSA signed; awaiting HIPAA BAA & Clinical EULA execution before onboarding RBT tablets.'
    );
  }
  // Backfill clinics table from clinic_licenses & ensure clinic_id is set on all users/clients/licenses
  if (!get("SELECT COUNT(*) c FROM clinics").c) {
    const lics = all('SELECT * FROM clinic_licenses ORDER BY id ASC');
    const nowIso = new Date().toISOString();
    lics.forEach((lic, idx) => {
      const slug = String(lic.clinic_name || `clinic-${idx + 1}`).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) || `clinic-${idx + 1}`;
      const cr = run(
        'INSERT INTO clinics(name,slug,owner_email,status,plan_tier,billing_cycle,onboarding_status,baa_status,current_period_end,license_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
        lic.clinic_name,
        slug,
        lic.contact_email || '',
        lic.status || 'active',
        lic.tier || 'growth',
        lic.billing_cycle || 'annual',
        lic.status === 'active' ? 'active' : 'pilot',
        lic.baa_signed_by ? 'executed' : 'pending',
        lic.expires_at || '',
        lic.id,
        nowIso
      );
      const cid = Number(cr.lastInsertRowid);
      run('UPDATE clinic_licenses SET clinic_id=? WHERE id=?', cid, lic.id);
    });
  }
  // Backfill firebase_uid & clinic_id on existing users & clients
  for (const usr of all('SELECT * FROM users')) {
    const targetClinic = usr.role === 'SUPER_ADMIN' ? 0 : (Number(usr.clinic_id) || 1);
    if (!usr.firebase_uid || usr.clinic_id === undefined || usr.clinic_id === null) {
      run('UPDATE users SET firebase_uid=?, created_at=?, clinic_id=? WHERE id=?',
        usr.firebase_uid || FB.generateFirebaseUid(usr.email),
        usr.created_at || new Date().toISOString(),
        targetClinic,
        usr.id);
    }
  }
  for (const cl of all('SELECT * FROM clients')) {
    if (!cl.clinic_id) {
      run('UPDATE clients SET clinic_id=? WHERE id=?', 1, cl.id);
    }
    if (DEMO_MODE && !cl.address && cl.name === 'Eleanor') {
      run('UPDATE clients SET address=?, meeting_point=? WHERE id=?',
        '412 Maple Grove Ave, Springfield, IL 62704',
        'Check in at front porch or Maple Elementary Main Office (Room 104)',
        cl.id);
    } else if (DEMO_MODE && !cl.address && cl.name === 'Leon') {
      run('UPDATE clients SET address=?, meeting_point=? WHERE id=?',
        '885 Cedar Creek Dr, Apt 2B, Springfield, IL 62704',
        'Park in visitor lot B; ring buzzer #204 and meet Mr. Okafor at side entryway',
        cl.id);
    }
  }
  for (const ev of all('SELECT * FROM behavior_events')) {
    if (!ev.observed_at || !ev.recorded_at) {
      const obs = ev.observed_at || ev.ts || new Date().toISOString();
      const rec = ev.recorded_at || ev.ts || obs;
      const dur = Number(ev.duration_sec) || 0;
      const startTs = ev.start_ts || (dur > 0 ? new Date(new Date(obs).getTime() - dur * 1000).toISOString() : '');
      const endTs = ev.end_ts || (dur > 0 ? obs : '');
      const orig = ev.original_value_json || JSON.stringify({
        behavior_name: ev.behavior_name,
        measurement_type: ev.measurement_type,
        count: ev.count,
        duration_sec: dur,
        latency_sec: ev.latency_sec || 0,
        irt_sec: ev.irt_sec || 0,
        start_ts: startTs,
        end_ts: endTs,
        observed_at: obs,
        recorded_at: rec,
        intensity: ev.intensity || 'Moderate',
        notes: ev.notes || ''
      });
      run('UPDATE behavior_events SET start_ts=?, end_ts=?, observed_at=?, recorded_at=?, original_value_json=?, edit_history_json=? WHERE id=?',
        startTs, endTs, obs, rec, orig, ev.edit_history_json || '[]', ev.id);
    }
  }
  for (const s of all('SELECT * FROM sessions')) {
    if (!get('SELECT id FROM session_events WHERE session_id=? AND event_type=?', s.id, 'SESSION_START')) {
      const startIso = s.start || new Date().toISOString();
      const origStart = JSON.stringify({ event_type: 'SESSION_START', label: 'Session Started', start_ts: startIso, observed_at: startIso, recorded_at: startIso });
      run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
        s.id, s.client_id, s.user_id, 'SESSION_START', 'Session Started', startIso, startIso, 0, startIso, startIso, 'Timestamped session-start event', origStart, '[]', '{}');
      if (s.end) {
        const endIso = s.end;
        const durSec = Math.max(0, Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 1000)) || ((Number(s.units) || 0) * 900);
        const origEnd = JSON.stringify({ event_type: 'SESSION_END', label: 'Session Ended', start_ts: startIso, end_ts: endIso, duration_sec: durSec, observed_at: endIso, recorded_at: endIso });
        run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
          s.id, s.client_id, s.user_id, 'SESSION_END', `Session Ended (${s.units || 0} units)`, startIso, endIso, durSec, endIso, endIso, 'Timestamped session-end event', origEnd, '[]', '{}');
      }
    }
  }
  ensureStaffProfilesSeeded();
}
upgradeExistingData();
if (ON_VERCEL && ALLOW_CLIENT_VAULT) FB.loadVaultSnapshot(db);
isSeeding = false;

// ---------- access control & multi-tenant isolation ----------
const getUserClinicId = (u) => {
  if (!u) return 1;
  if (u.role === 'SUPER_ADMIN') return 0;
  return Number(u.clinic_id) || 1;
};

const isPlatformAdmin = (u) => {
  if (!u) return false;
  if (u.role === 'SUPER_ADMIN') return true;
  // In demo/test mode, the flagship clinic (clinic_id=1) Owner can demo platform licensing/CRM;
  // in PRODUCTION_MODE (or for any clinic_id > 1), only SUPER_ADMIN has platform-wide access.
  if (!PRODUCTION_MODE && u.role === 'OWNER' && getUserClinicId(u) === 1) return true;
  return false;
};

function getClinicLicense(clinicId) {
  const cid = Number(clinicId);
  if (!cid || cid === 0) return null;
  const rows = all('SELECT * FROM clinic_licenses ORDER BY id DESC');
  const match = rows.find((l) => Number(l.clinic_id) === cid);
  if (match) return match;
  if (cid === 1) return getPrimaryLicense();
  return null;
}

function getEffectiveLicenseForUser(u) {
  if (!u || u.role === 'SUPER_ADMIN') return null;
  return getClinicLicense(getUserClinicId(u));
}

function canSeeClient(u, cid) {
  if (!u) return false;
  if (u.role === 'SUPER_ADMIN') return true;
  const clientFields = PRODUCTION_MODE ? 'id, clinic_id, parent_id, caregiver_access_key' : 'id, clinic_id, parent_id';
  const clientRow = get(`SELECT ${clientFields} FROM clients WHERE id=?`, +cid);
  if (clientRow) {
    const uClinic = getUserClinicId(u);
    const cClinic = Number(clientRow.clinic_id) || 1;
    if (uClinic !== cClinic) return false; // Hard multi-tenant clinic boundary
  }
  if (u.role === 'BCBA' || u.role === 'OWNER' || u.role === 'ADMIN') return true;
  if (u.role === 'RBT') return !!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', +cid, u.id);
  if (u.role === 'PARENT') return Boolean(clientRow && Number(clientRow.parent_id) === Number(u.id) && (!PRODUCTION_MODE || clientRow.caregiver_access_key));
  return false;
}

const visibleClients = (u) => {
  if (!u) return [];
  if (u.role === 'SUPER_ADMIN') return all('SELECT * FROM clients ORDER BY name');
  const uClinic = getUserClinicId(u);
  const inClinic = (rows) => rows.filter((c) => (Number(c.clinic_id) || 1) === uClinic);
  if (u.role === 'BCBA' || u.role === 'OWNER' || u.role === 'ADMIN') return inClinic(all('SELECT * FROM clients ORDER BY name'));
  if (u.role === 'RBT') return inClinic(all('SELECT c.* FROM clients c JOIN assignments a ON a.client_id=c.id WHERE a.user_id=? ORDER BY name', u.id));
  return inClinic(all('SELECT * FROM clients WHERE parent_id=?', u.id)).filter((c) => !PRODUCTION_MODE || c.caregiver_access_key);
};

// Bounded sliding-window rate limiter (Postgres-shared in HIPAA production) + proxy-safe client IP extractor
const rateBuckets = new Map();
const MAX_RATE_BUCKETS = 10000;
let nextAuthStateCleanup = 0;
function checkRateLimit(key, maxHits = 30, windowMs = 60000) {
  const now = Date.now();
  if (DB_ENGINE === 'postgres') {
    if (now >= nextAuthStateCleanup) {
      run('DELETE FROM auth_security_state WHERE expires_at < ?', now);
      run('DELETE FROM mfa_consumed_challenges WHERE expires_at < ?', now);
      nextAuthStateCleanup = now + 60000;
    }
    const bucket = `rate:${sign(key)}:${Math.floor(now / windowMs)}`;
    const result = get(
      'INSERT INTO auth_security_state(key,value,expires_at) VALUES(?,?,?) ON CONFLICT (key) DO UPDATE SET value=auth_security_state.value+1 WHERE auth_security_state.value < ? RETURNING value',
      bucket, 1, (Math.floor(now / windowMs) + 1) * windowMs, maxHits
    );
    if (!result) bad(429, 'Too many requests. Please wait a moment and try again.');
    return;
  }
  if (process.env.NODE_ENV === 'test') return;
  if (rateBuckets.size > 4000) {
    for (const [k, list] of rateBuckets.entries()) {
      const fresh = list.filter((ts) => now - ts < 300000);
      if (fresh.length) rateBuckets.set(k, fresh);
      else rateBuckets.delete(k);
    }
    if (rateBuckets.size >= MAX_RATE_BUCKETS) rateBuckets.clear();
  }
  const arr = (rateBuckets.get(key) || []).filter((ts) => now - ts < windowMs);
  if (arr.length >= maxHits) {
    const e = new Error('Too many requests. Please wait a moment and try again.');
    e.code = 429;
    throw e;
  }
  arr.push(now);
  rateBuckets.set(key, arr);
}
function extractClientIp(req) {
  if (PRODUCTION_MODE || process.env.EBA_TRUST_EDGE_IP_HEADER === '1') {
    const edgeRaw = String((req && req.headers && req.headers['x-eba-client-ip']) || '').trim();
    if (edgeRaw) {
      const candidate = edgeRaw.split(',').map((s) => s.trim()).find((s) => net.isIP(s) !== 0);
      if (candidate) return candidate.slice(0, 64);
    }
  }
  const vercelIp = ON_VERCEL && String((req && req.headers && req.headers['x-vercel-forwarded-for']) || '').split(',').map((s) => s.trim()).filter(Boolean).pop();
  if (vercelIp) return vercelIp.slice(0, 64);
  if (ON_VERCEL || PRODUCTION_MODE || process.env.TRUST_PROXY === '1') {
    const xffParts = String((req && req.headers && req.headers['x-forwarded-for']) || '').split(',').map((s) => s.trim()).filter(Boolean);
    if (xffParts.length) return xffParts[xffParts.length - 1].slice(0, 64);
  }
  return String((req && req.socket && req.socket.remoteAddress) || '127.0.0.1').trim().slice(0, 64);
}
function hashInviteToken(rawToken) {
  return crypto.createHash('sha256').update('eba-invite:' + String(rawToken || '').trim()).digest('hex');
}
function findInviteByToken(rawToken) {
  const clean = String(rawToken || '').trim();
  if (!clean) return null;
  const byHash = get('SELECT * FROM staff_invites WHERE token_hash=?', hashInviteToken(clean));
  if (byHash) return byHash;
  if (!PRODUCTION_MODE) {
    return get('SELECT * FROM staff_invites WHERE token=?', clean);
  }
  return null;
}

// ---------- progress & clinical mastery intelligence ----------
function goalProgress(goal) {
  const scoringRule = goal.scoring_rule || 'independent_only';
  const reqSessions = Math.max(1, Number(goal.mastery_sessions) || 3);
  const rows = all('SELECT session_id, level, trial_type, ts FROM trials WHERE goal_id=? ORDER BY session_id', goal.id);
  const bySession = {};
  rows.forEach((r) => { (bySession[r.session_id] ||= []).push(r.level); });
  const series = Object.entries(bySession).map(([sid, ls]) => {
    const sum = G.summarize(ls, scoringRule);
    return {
      session: +sid,
      pct: sum.indepPct,
      correctPct: sum.correctPct,
      promptedPct: sum.promptedPct,
      n: sum.opportunities,
      rawTotal: sum.rawTotal,
      indepCount: sum.indepCount,
      promptedCount: sum.promptedCount,
      correctCount: sum.correctCount,
      indepNumDenom: sum.indepNumDenom,
      correctNumDenom: sum.correctNumDenom,
      promptedNumDenom: sum.promptedNumDenom,
      prompts: sum.counts
    };
  });

  const overallSummary = G.summarize(rows, scoringRule);
  const recent = series.slice(-reqSessions);
  const current = recent.length ? Math.round(recent.reduce((a, b) => a + b.pct, 0) / recent.length) : null;
  const recentIndepSum = recent.reduce((a, b) => a + (b.indepCount || 0), 0);
  const recentOppSum = recent.reduce((a, b) => a + (b.n || 0), 0);
  const currentNumDenom = recent.length ? `${recentIndepSum}/${recentOppSum}` : '0/0';

  let trend = 'Not enough data';
  if (current !== null) trend = current > goal.baseline + 5 ? 'Improving' : current < goal.baseline - 5 ? 'Declining' : 'Flat';

  // Automated Mastery, Plateau & Regression Detection (Durriya Anwar Checklist §12)
  const targetThreshold = goal.target || 80;
  const isMasteredCriteriaMet = recent.length >= reqSessions && recent.every((s) => (scoringRule === 'include_prompted' ? s.correctPct : s.pct) >= targetThreshold);
  const isStalled = series.length >= 3 && current !== null && current <= (goal.baseline + 3);
  const latestSessionPct = series.length ? series[series.length - 1].pct : null;
  const regressionDetected = goal.status === 'mastered' && latestSessionPct !== null && latestSessionPct < (targetThreshold - 10);

  let recommendation = null;
  if (regressionDetected) {
    recommendation = `⚠️ Regression Alert: Mastered target dropped to ${latestSessionPct}% (${series[series.length - 1].indepNumDenom}) in latest probe. Recommend BCBA review.`;
  } else if (goal.status === 'mastered') {
    recommendation = 'Goal Mastered — Active in Maintenance & Generalization';
  } else if (goal.status === 'on_hold') {
    recommendation = '⏸ Program On Hold per BCBA clinical direction.';
  } else if (goal.status === 'discontinued') {
    recommendation = '⏹ Program Discontinued per BCBA treatment plan revision.';
  } else if (goal.status === 'revised') {
    recommendation = '🔄 Program Revised — updated prompt hierarchy or mastery criterion active.';
  } else if (isMasteredCriteriaMet) {
    recommendation = `🎯 Mastery Criteria Met (${current}% avg [${currentNumDenom}] across last ${reqSessions} sessions). Flagged for BCBA review — do not advance without clinician sign-off.`;
  } else if (isStalled) {
    recommendation = `⚠️ Target Stalled (${current}% [${currentNumDenom}] vs ${goal.baseline}% baseline). Recommend reviewing prompt hierarchy (${goal.prompt_strategy || 'Least-to-Most'}) or environmental adaptations.`;
  }

  const rawConfigPrompts = String(goal.configured_prompts || 'I,V,G').trim();
  const configuredPromptsList = rawConfigPrompts.split(',').map((s) => s.trim()).filter(Boolean);

  return {
    ...goal,
    domain: (goal.domain && String(goal.domain).trim()) || 'Communication / Manding',
    prompt_strategy: goal.prompt_strategy || 'Least-to-Most',
    scoring_rule: scoringRule,
    mastery_sessions: reqSessions,
    configured_prompts: rawConfigPrompts || 'I,V,G',
    configuredPrompts: configuredPromptsList.length ? configuredPromptsList : ['I', 'V', 'G'],
    series,
    current,
    currentNumDenom,
    overallNumDenom: overallSummary.indepNumDenom,
    overallCorrectNumDenom: overallSummary.correctNumDenom,
    overallPromptedNumDenom: overallSummary.promptedNumDenom,
    trend,
    mastery_met: isMasteredCriteriaMet,
    stalled: isStalled,
    regression: regressionDetected,
    recommendation
  };
}

// ---------- FBA & ABC Behavioral Analytics Engine ----------
function buildAbcSummary(rawAbc) {
  const total = rawAbc.length;
  const abcFunctions = { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 };
  const abcBehaviors = {};
  const hourlyDistribution = {};
  for (let h = 8; h <= 17; h++) {
    hourlyDistribution[h] = {
      hour: h,
      label: `${h > 12 ? h - 12 : h}:00 ${h >= 12 ? 'PM' : 'AM'}`,
      count: 0,
      antecedents: {},
      functions: { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 }
    };
  }

  const byDay = {};
  const byAntecedent = {};
  const byConsequence = {};
  const byBehaviorDetail = {};

  rawAbc.forEach((a) => {
    const fn = a.perceived_function && abcFunctions[a.perceived_function] !== undefined ? a.perceived_function : 'Escape';
    if (a.perceived_function && abcFunctions[a.perceived_function] !== undefined) abcFunctions[a.perceived_function]++;
    const beh = a.behavior || 'Unspecified';
    abcBehaviors[beh] = (abcBehaviors[beh] || 0) + 1;

    if (!byBehaviorDetail[beh]) {
      byBehaviorDetail[beh] = { behavior: beh, count: 0, functions: { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 } };
    }
    byBehaviorDetail[beh].count++;
    byBehaviorDetail[beh].functions[fn] = (byBehaviorDetail[beh].functions[fn] || 0) + 1;

    const ant = a.antecedent || 'Unstructured / Other';
    if (!byAntecedent[ant]) {
      byAntecedent[ant] = { antecedent: ant, count: 0, functions: { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 }, behaviors: {} };
    }
    byAntecedent[ant].count++;
    byAntecedent[ant].functions[fn] = (byAntecedent[ant].functions[fn] || 0) + 1;
    byAntecedent[ant].behaviors[beh] = (byAntecedent[ant].behaviors[beh] || 0) + 1;

    const con = a.consequence || 'Standard Redirection';
    if (!byConsequence[con]) {
      byConsequence[con] = { consequence: con, count: 0, functions: { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 }, deescalatedCount: 0 };
    }
    byConsequence[con].count++;
    byConsequence[con].functions[fn] = (byConsequence[con].functions[fn] || 0) + 1;
    if (/calm|de-escalat|safe|independent|redirected|washed|transitioned|within|settled|completed|praise/i.test(a.notes || '') || /card|timer|schedule|choice|headphone|first\/then|pecs/i.test(con)) {
      byConsequence[con].deescalatedCount++;
    }

    if (a.ts) {
      const dt = new Date(a.ts);
      const hour = dt.getHours();
      if (hourlyDistribution[hour]) {
        hourlyDistribution[hour].count++;
        hourlyDistribution[hour].antecedents[ant] = (hourlyDistribution[hour].antecedents[ant] || 0) + 1;
        hourlyDistribution[hour].functions[fn] = (hourlyDistribution[hour].functions[fn] || 0) + 1;
      }
      const dayKey = String(a.ts).slice(0, 10);
      if (!byDay[dayKey]) {
        byDay[dayKey] = {
          date: dayKey,
          label: dt.toLocaleDateString('en-US', { month: 'short', day: 'numeric' }),
          count: 0,
          functions: { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 },
          behaviors: {}
        };
      }
      byDay[dayKey].count++;
      byDay[dayKey].functions[fn] = (byDay[dayKey].functions[fn] || 0) + 1;
      byDay[dayKey].behaviors[beh] = (byDay[dayKey].behaviors[beh] || 0) + 1;
    }
  });

  let peakHour = null;
  let maxCount = 0;
  Object.values(hourlyDistribution).forEach((h) => {
    if (h.count > maxCount) {
      maxCount = h.count;
      peakHour = h;
    }
  });
  const scatterplot = {
    hourly: Object.values(hourlyDistribution),
    peakWindow: peakHour && maxCount > 0 ? {
      hour: peakHour.hour,
      label: peakHour.label,
      count: peakHour.count,
      primaryAntecedent: Object.entries(peakHour.antecedents).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Transition'
    } : null
  };

  const dailySeries = Object.values(byDay).sort((a, b) => a.date.localeCompare(b.date));
  const phaseSplitIdx = dailySeries.length >= 3 ? Math.max(1, Math.floor(dailySeries.length * 0.4)) : 1;
  dailySeries.forEach((d, idx) => {
    d.phase = idx < phaseSplitIdx ? 'Baseline' : 'BIP / FCT Intervention';
  });

  const baselineDays = dailySeries.slice(0, phaseSplitIdx);
  const interventionDays = dailySeries.slice(phaseSplitIdx);
  const baselineRate = baselineDays.length
    ? +(baselineDays.reduce((s, d) => s + d.count, 0) / baselineDays.length).toFixed(1)
    : (total ? +total.toFixed(1) : 0);
  const currentRate = interventionDays.length
    ? +(interventionDays.reduce((s, d) => s + d.count, 0) / interventionDays.length).toFixed(1)
    : baselineRate;
  const pctChange = baselineRate > 0 ? Math.round(((currentRate - baselineRate) / baselineRate) * 100) : 0;
  const trendDirection = pctChange <= -15 ? 'Decreasing (Improving)' : pctChange >= 15 ? 'Increasing (Needs Review)' : 'Stable';

  const fnEntries = Object.entries(abcFunctions).sort((a, b) => b[1] - a[1]);
  const topFn = fnEntries[0] || ['Escape', 0];
  const dominantFunction = {
    name: topFn[0],
    count: topFn[1],
    pct: total ? Math.round((topFn[1] / total) * 100) : 0,
    secondaryName: fnEntries[1] && fnEntries[1][1] > 0 ? fnEntries[1][0] : null,
    secondaryPct: fnEntries[1] && total ? Math.round((fnEntries[1][1] / total) * 100) : 0
  };

  const antecedentMatrix = Object.values(byAntecedent)
    .sort((a, b) => b.count - a.count)
    .map((item) => {
      const primaryFn = Object.entries(item.functions).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Escape';
      const primaryBeh = Object.entries(item.behaviors).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Behavior';
      return {
        ...item,
        pct: total ? Math.round((item.count / total) * 100) : 0,
        primaryFunction: primaryFn,
        primaryBehavior: primaryBeh
      };
    });

  const consequenceMatrix = Object.values(byConsequence)
    .sort((a, b) => b.count - a.count)
    .map((item) => {
      const primaryFn = Object.entries(item.functions).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Escape';
      return {
        ...item,
        pct: total ? Math.round((item.count / total) * 100) : 0,
        primaryFunction: primaryFn,
        deescalationRate: item.count ? Math.round((item.deescalatedCount / item.count) * 100) : 100
      };
    });

  const behaviorMatrix = Object.values(byBehaviorDetail)
    .sort((a, b) => b.count - a.count)
    .map((item) => {
      const primaryFn = Object.entries(item.functions).sort((a, b) => b[1] - a[1])[0]?.[0] || 'Escape';
      return {
        ...item,
        pct: total ? Math.round((item.count / total) * 100) : 0,
        primaryFunction: primaryFn
      };
    });

  const totalDeescalated = consequenceMatrix.reduce((s, c) => s + c.deescalatedCount, 0);
  const replacementSuccessRate = total ? Math.round((totalDeescalated / total) * 100) : 100;

  return {
    total,
    functions: abcFunctions,
    behaviors: abcBehaviors,
    scatterplot,
    dailySeries,
    dominantFunction,
    reductionMetrics: {
      baselineRate,
      currentRate,
      pctChange,
      trendDirection,
      observationDays: dailySeries.length,
      phaseSplitIdx,
      replacementSuccessRate
    },
    antecedentMatrix,
    consequenceMatrix,
    behaviorMatrix
  };
}

// ---------- API ----------
const routes = [];
const caregiverRoutes = new Set([
  'GET /api/me', 'POST /api/logout', 'GET /api/clients', 'GET /api/clients/:id', 'POST /api/stories/:id/read-log',
  'POST /api/auth/change-password', 'GET /api/auth/mfa/status', 'POST /api/auth/mfa/setup', 'POST /api/auth/mfa/enable', 'POST /api/auth/mfa/disable'
]);
const route = (m, p, fn, opts = {}) => routes.push({ m, path: p, re: new RegExp('^' + p.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, ...opts });
const bad = (code, msg, apiCode) => { const e = new Error(msg); e.code = code; e.apiCode = apiCode; throw e; };
const need = (u, ...roles) => {
  if (!u) bad(401, 'Login required');
  if (u.role === 'SUPER_ADMIN' && (roles.includes('OWNER') || roles.includes('ADMIN') || roles.includes('SUPER_ADMIN'))) return;
  if (!roles.includes(u.role)) bad(403, 'Not allowed');
};
const needPlatformAdmin = (u) => {
  if (!u) bad(401, 'Login required');
  if (!isPlatformAdmin(u)) bad(403, 'Platform Super-Admin access required');
};
const clientOr403 = (u, cid) => { if (!canSeeClient(u, +cid)) bad(403, 'No access to this client'); };

function buildAuthCookies(tok, refreshToken, ctx = null, userRow = null) {
  const isHttps = ON_VERCEL || PRODUCTION_MODE || (ctx && String(ctx.origin || '').startsWith('https://'));
  const sec = isHttps ? '; Secure' : '';
  const cookiesOut = [`tok=${tok}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${sec}`];
  if (refreshToken) {
    cookiesOut.push(`fbt=${encodeURIComponent(refreshToken)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=28800${sec}`);
  }
  if (ALLOW_STATELESS_SESSION_CARRYOVER) {
    const parsed = parseTokenParts(tok);
    if (parsed) {
      const usr = userRow || get('SELECT id,name,email,role,firebase_uid,clinic_id FROM users WHERE id=?', parsed.uid);
      if (usr) {
        const now = Date.now();
        const ebsCookie = buildSealedSessionCookie(usr, parsed.jti, parsed.exp, now, now, ctx, parsed.uid);
        if (ebsCookie) cookiesOut.push(ebsCookie);
      }
    }
  }
  return cookiesOut.length === 1 ? cookiesOut[0] : cookiesOut;
}

function summarizeGoalsByDomain(goalsList = []) {
  const buckets = new Map();
  (goalsList || []).forEach((g) => {
    const dom = String((g && g.domain) || 'Communication / Manding').trim() || 'Communication / Manding';
    if (!buckets.has(dom)) {
      buckets.set(dom, {
        domain: dom,
        totalGoals: 0,
        activeCount: 0,
        masteredCount: 0,
        readyCount: 0,
        stalledCount: 0,
        scoredSum: 0,
        scoredCount: 0,
        completedTrials: 0,
        plannedTrials: 0,
        goalIds: []
      });
    }
    const b = buckets.get(dom);
    b.totalGoals += 1;
    b.goalIds.push(g.id);
    if (g.status === 'mastered') b.masteredCount += 1;
    else b.activeCount += 1;
    if (g.mastery_met && g.status !== 'mastered') b.readyCount += 1;
    if (g.stalled && g.status !== 'mastered') b.stalledCount += 1;
    const score = typeof g.current === 'number' ? g.current : (typeof g.baseline === 'number' ? g.baseline : null);
    if (score !== null && g.status !== 'mastered') {
      b.scoredSum += score;
      b.scoredCount += 1;
    }
    if (g.summary) {
      b.completedTrials += Number(g.summary.total ?? g.summary.rawTotal ?? 0);
    }
    b.plannedTrials += Number(g.planned_trials) || 10;
  });
  return Array.from(buckets.values()).map((b) => ({
    domain: b.domain,
    totalGoals: b.totalGoals,
    activeCount: b.activeCount,
    masteredCount: b.masteredCount,
    readyCount: b.readyCount,
    stalledCount: b.stalledCount,
    avgPct: b.scoredCount ? Math.round(b.scoredSum / b.scoredCount) : 0,
    completedTrials: b.completedTrials,
    plannedTrials: b.plannedTrials,
    goalIds: b.goalIds
  }));
}

const EBA_SERVER_BUILD = '20261231_01';
const MAX_ACTIVE_SESSION_BANNER_AGE_MS = 18 * 60 * 60 * 1000;

function listOpenSessionsForUser(u) {
  if (!u || u.role === 'PARENT') return [];
  const nowMs = Date.now();
  const openRows = all('SELECT * FROM sessions ORDER BY id DESC').filter((s) => {
    if (!s || s.end) return false;
    if (!canSeeClient(u, s.client_id)) return false;
    // RBTs only see their own active therapy sessions (never another clinician's open session)
    if (u.role === 'RBT' && Number(s.user_id) !== Number(u.id)) return false;
    // Exclude abandoned/stale sessions older than 18 hours from the live-session resume banner
    if (s.start) {
      const startMs = new Date(s.start).getTime();
      if (Number.isFinite(startMs) && (nowMs - startMs) > MAX_ACTIVE_SESSION_BANNER_AGE_MS) return false;
    }
    return true;
  });
  const mapped = openRows.map((s) => {
    const cl = get('SELECT id,name FROM clients WHERE id=?', s.client_id);
    if (!cl) return null;
    const stf = get('SELECT id,name FROM users WHERE id=?', s.user_id);
    const ap = s.appointment_id ? get('SELECT id,setting FROM appointments WHERE id=?', s.appointment_id) : null;
    const ownedByMe = Number(s.user_id) === Number(u.id);
    return {
      id: Number(s.id),
      appointment_id: Number(s.appointment_id) || 0,
      client_id: Number(s.client_id),
      client_name: cl.name,
      user_id: Number(s.user_id) || 0,
      staff_name: stf ? stf.name : '',
      setting: (ap && ap.setting) || 'Clinic',
      start: s.start || '',
      paused: Boolean(s.pause_started_at),
      pause_started_at: s.pause_started_at || '',
      total_pause_sec: Number(s.total_pause_sec) || 0,
      owned_by_me: ownedByMe
    };
  }).filter(Boolean);
  mapped.sort((a, b) => {
    if (a.owned_by_me !== b.owned_by_me) return a.owned_by_me ? -1 : 1;
    return String(b.start || '').localeCompare(String(a.start || ''));
  });
  return mapped;
}

function listSidebarClientsForUser(u) {
  if (!u) return [];
  return all('SELECT id,name,status FROM clients ORDER BY id')
    .filter((c) => c && String(c.status || 'active') !== 'archived' && canSeeClient(u, c.id))
    .map((c) => ({ id: Number(c.id), name: String(c.name || 'Client') }));
}

function assertClinicBaaExecuted(u, clinicId = null) {
  if (!PRODUCTION_MODE || !u || u.role === 'SUPER_ADMIN') return;
  const effClinicId = Number(clinicId) || getUserClinicId(u);
  const clinic = effClinicId ? get('SELECT id,name,baa_status FROM clinics WHERE id=?', effClinicId) : null;
  if (!clinic || String(clinic.baa_status || '').toLowerCase() !== 'executed') {
    logAudit(u, {
      clinic_id: effClinicId,
      entity_type: 'clinic',
      entity_id: effClinicId,
      action: 'BAA_GATE_BLOCKED',
      outcome: 'DENIED',
      details: `Blocked PHI write before HIPAA BAA execution for clinic #${effClinicId}`
    });
    const e = new Error('HIPAA Business Associate Agreement (BAA) must be electronically executed by your Practice Owner before creating or storing patient clinical records.');
    e.code = 403;
    e.apiCode = 'BAA_REQUIRED';
    throw e;
  }
}

function clientHasClinicalRecords(cid) {
  const id = Number(cid);
  if (!id) return false;
  const directTables = [
    'sessions',
    'abc_logs',
    'behavior_events',
    'reauth_reports',
    'plans',
    'stories',
    'supervision_logs',
    'client_assessments',
    'assessment_findings',
    'goals'
  ];
  for (const tbl of directTables) {
    try {
      const cnt = get(`SELECT COUNT(*) c FROM ${tbl} WHERE client_id=?`, id);
      if (cnt && Number(cnt.c) > 0) return true;
    } catch (e) {}
  }
  return false;
}

function assertCanAdminStaffMember(actor, targetUser) {
  if (!targetUser) bad(404, 'Staff member not found');
  if (targetUser.role === 'SUPER_ADMIN' && actor.role !== 'SUPER_ADMIN') {
    bad(403, 'Cannot modify Platform Super-Admin account.');
  }
  if (!isPlatformAdmin(actor) && (Number(targetUser.clinic_id) || 1) !== getUserClinicId(actor)) {
    bad(403, 'Cannot manage staff outside your clinic.');
  }
  if (actor.role === 'ADMIN' && targetUser.role === 'OWNER') {
    bad(403, 'Administrators cannot modify Practice Owner accounts.');
  }
}

let cloudHydrated = false;
let lastCloudPullAtMs = 0;

async function pullCloudSnapshotNow({ user, fbtToken, emailHint } = {}) {
  if (PRODUCTION_MODE || DB_ENGINE === 'postgres') return null;
  if (user && user.role === 'PARENT') return null;
  const hydrateToken = await FB.getValidIdToken({
    uid: user && user.firebase_uid,
    email: (user && user.email) || emailHint || '',
    refreshToken: fbtToken || ''
  });
  if (!hydrateToken) return null;
  const remoteSnap = await FB.firestorePullSnapshot(hydrateToken, { role: user && user.role });
  if (remoteSnap && typeof db.mergeSnapshot === 'function') {
    db.mergeSnapshot(sanitizeSnapshotForMerge(remoteSnap));
    enforceSuperAdminPolicy();
    FB.saveVaultSnapshot(db);
    cloudHydrated = true;
    lastCloudPullAtMs = Date.now();
  }
  return remoteSnap;
}

function verifyLoginFactor(row, code) {
  const secret = MFA.decryptMfaSecret(row.mfa_secret, MFA_ENC_KEY);
  if (!secret) return null;
  if (DB_ENGINE === 'postgres') {
    const step = MFA.matchTotpStep(secret, code);
    if (step !== null && run('UPDATE users SET mfa_last_step=? WHERE id=? AND mfa_secret=? AND mfa_enabled=1 AND mfa_last_step < ?',
      step, row.id, row.mfa_secret, step).changes === 1) return 'TOTP';
  } else if (MFA.verifyTotp(secret, code, { userKey: `login:${row.id}` })) {
    return 'TOTP';
  }
  const hashes = parse(row.mfa_recovery_hashes) || [];
  const recovery = MFA.consumeRecoveryCode(code, hashes);
  if (!recovery.matched) return null;
  const result = run('UPDATE users SET mfa_recovery_hashes=? WHERE id=? AND mfa_recovery_hashes=?',
    JSON.stringify(recovery.remaining), row.id, row.mfa_recovery_hashes);
  return result.changes === 1 ? 'recovery code' : null;
}

function startMfaEnrollment(row, ctx) {
  const tok = makeToken(row.id, ctx, { enrollment: true });
  ctx.setCookie = buildAuthCookies(tok, null, ctx);
  return { id: row.id, email: row.email, role: row.role, mfa_enrollment_required: true };
}

async function passwordLogin(u, b, p, ctx) {
  const emailClean = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  if (PRODUCTION_MODE) checkRateLimit(`login-ip:${ctx.ip}`, 60, 60000);
  checkRateLimit(`login:${emailClean || (ctx && ctx.ip) || 'anon'}`, PRODUCTION_MODE ? 15 : 120, 60000);
  enforceSuperAdminPolicy();
  let row = get('SELECT * FROM users WHERE email=?', emailClean);

  const isSuperAdminTarget = Boolean(
    emailClean === 'founder@eba.test' ||
    (SUPER_ADMIN_ENV_EMAIL && emailClean === SUPER_ADMIN_ENV_EMAIL) ||
    (row && row.role === 'SUPER_ADMIN')
  );

  // SECURITY: Strictly lock Platform Super-Admin behind private env credentials & block default/weak passwords
  if (isSuperAdminTarget && !ALLOW_DEMO_SUPER_ADMIN) {
    if (!SUPER_ADMIN_ENV_CONFIGURED) {
      logAudit({ id: 0, name: emailClean || 'anonymous', role: 'SUPER_ADMIN' }, { entity_type: 'auth', action: 'LOGIN_FAILED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Blocked Super-Admin login on environment without EBA_SUPER_ADMIN_EMAIL/PASSWORD (${emailClean})` });
      bad(403, 'Platform Super-Admin login is disabled on this environment.');
    }
    if (emailClean !== SUPER_ADMIN_ENV_EMAIL || WEAK_SUPER_ADMIN_PASSWORDS.has(password.toLowerCase())) {
      logAudit(row || { id: 0, name: emailClean || 'anonymous', role: 'SUPER_ADMIN' }, { entity_type: 'auth', entity_id: row ? row.id : 0, action: 'LOGIN_FAILED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Blocked unauthorized or weak-password Super-Admin login attempt (${emailClean})` });
      bad(401, 'Invalid email or password');
    }
  }

  // If a cold demo serverless instance on Vercel receives a login for a user in the client's HMAC-signed vault, restore that user first
  // SECURITY: Strictly verify server-issued HMAC signature on vaultUser and forbid privileged role injection
  if (!row && ALLOW_CLIENT_VAULT && b.vaultUser && typeof b.vaultUser === 'object') {
    const requestedVaultRole = String(b.vaultUser.role || 'BCBA').toUpperCase();
    const validSig = verifyVaultUser(b.vaultUser);
    const emailMatches = String(b.vaultUser.email || '').trim().toLowerCase() === emailClean;
    if (isSuperAdminTarget || !validSig || !emailMatches || ['SUPER_ADMIN', 'OWNER', 'ADMIN'].includes(requestedVaultRole)) {
      logAudit({ id: 0, name: emailClean, role: 'UNKNOWN' }, { entity_type: 'auth', action: 'VAULT_ROLE_ESCALATION_BLOCKED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Blocked forged or unsigned vaultUser injection for ${emailClean}` });
      bad(403, 'Unauthorized or invalid vault user payload.');
    }
    const safeVaultRole = ['BCBA', 'RBT', 'PARENT'].includes(requestedVaultRole) ? requestedVaultRole : 'BCBA';
    const r = run('INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
      b.vaultUser.name || 'Clinician', emailClean, b.vaultUser.pw, safeVaultRole,
      b.vaultUser.firebase_uid || FB.generateFirebaseUid(emailClean), b.vaultUser.created_at || new Date().toISOString(), 1);
    row = get('SELECT * FROM users WHERE id=?', Number(r.lastInsertRowid));
  }

  // Attempt live Firebase Auth sign-in only for non-Super-Admin accounts when not in PostgreSQL production mode
  let fbAuth = (DB_ENGINE === 'postgres' || isSuperAdminTarget) ? { fallback: true } : await FB.firebaseAuthRequest('accounts:signInWithPassword', { email: emailClean, password });
  if (DB_ENGINE !== 'postgres' && !isSuperAdminTarget && (!fbAuth || fbAuth.error || !fbAuth.idToken) && row && verify(password, row.pw) && password.length >= 6) {
    const signUpAuth = await FB.firebaseAuthRequest('accounts:signUp', { email: emailClean, password, displayName: row.name || 'Clinician' });
    if (signUpAuth && !signUpAuth.error && signUpAuth.idToken) {
      fbAuth = signUpAuth;
    }
  }
  const liveFirebaseAuthed = Boolean(DB_ENGINE !== 'postgres' && !isSuperAdminTarget && fbAuth && !fbAuth.fallback && !fbAuth.error && fbAuth.idToken && fbAuth.localId);

  if (liveFirebaseAuthed) {
    const fbUid = fbAuth.localId;
    const fbProfile = await FB.firestoreGetUserProfile(fbAuth.idToken, fbUid);
    const rawResolvedRole = String((fbProfile && fbProfile.role) || (row && row.role) || 'BCBA').toUpperCase();
    const resolvedRole = ['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER', 'PARENT'].includes(rawResolvedRole) ? rawResolvedRole : 'BCBA';

    if (resolvedRole !== 'PARENT' && ALLOW_CLIENT_VAULT) {
      const remoteSnap = await FB.firestorePullSnapshot(fbAuth.idToken, { role: resolvedRole });
      if (remoteSnap && typeof db.mergeSnapshot === 'function') {
        db.mergeSnapshot(sanitizeSnapshotForMerge(remoteSnap));
        enforceSuperAdminPolicy();
        FB.saveVaultSnapshot(db);
        cloudHydrated = true;
      }
    }

    row = get('SELECT * FROM users WHERE email=?', emailClean);
    const resolvedClinicId = Number((fbProfile && fbProfile.clinicId) || (row && row.clinic_id) || 1) || 1;
    if (!row) {
      const displayName = (fbProfile && fbProfile.name) || (fbAuth && fbAuth.displayName) || emailClean.split('@')[0];
      const createdAt = (fbProfile && fbProfile.createdAt) || new Date().toISOString();
      const r = run(
        'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
        displayName, emailClean, hash(password), resolvedRole, fbUid, createdAt, resolvedClinicId
      );
      row = get('SELECT * FROM users WHERE id=?', Number(r.lastInsertRowid));
      if (resolvedRole === 'RBT' && DEMO_MODE && resolvedClinicId === 1) {
        const clientsList = all('SELECT id,clinic_id FROM clients').filter((c) => (Number(c.clinic_id) || 1) === 1);
        clientsList.forEach((c) => {
          if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', c.id, row.id)) {
            run('INSERT INTO assignments VALUES(?,?)', c.id, row.id);
          }
        });
      }
    } else {
      try {
        run('UPDATE users SET firebase_uid=?, pw=? WHERE id=?', fbUid, hash(password), row.id);
        row = get('SELECT * FROM users WHERE id=?', row.id);
      } catch (e) {}
    }

    FB.firestoreUpsertUserProfile(fbAuth.idToken, {
      uid: fbUid,
      name: row.name,
      email: emailClean,
      role: row.role,
      clinicId: getUserClinicId(row) || 1,
      createdAt: row.created_at || new Date().toISOString(),
      isCreate: !fbProfile
    }).catch(() => {});
  } else {
    if (fbAuth && fbAuth.error === 'USER_DISABLED') {
      logAudit(row || { id: 0, name: emailClean, role: 'UNKNOWN' }, { entity_type: 'auth', action: 'LOGIN_FAILED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Disabled account login attempt (${emailClean})` });
      bad(403, 'This account has been disabled.');
    }
    const isLiveFirebaseUser = Boolean(row && row.firebase_uid && !String(row.firebase_uid).startsWith('fb_'));
    if (isLiveFirebaseUser && fbAuth && (fbAuth.error === 'INVALID_PASSWORD' || fbAuth.error === 'INVALID_LOGIN_CREDENTIALS')) {
      logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'LOGIN_FAILED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Invalid password for ${emailClean}` });
      bad(401, 'Invalid email or password');
    }
    if (!row || !verify(password, row.pw)) {
      logAudit(row || { id: 0, name: emailClean || 'anonymous', role: 'UNKNOWN' }, { entity_type: 'auth', entity_id: row ? row.id : 0, action: 'LOGIN_FAILED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Failed login attempt for ${emailClean || '(empty email)'}` });
      bad(401, 'Invalid email or password');
    }
  }

  const primaryLic = getEffectiveLicenseForUser(row);
  if (String(row.status || 'active') === 'disabled') {
    logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'LOGIN_FAILED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Blocked login for deactivated account (${row.email})` });
    bad(403, 'This account has been deactivated by your clinic administrator.');
  }
  if (row.role !== 'OWNER' && row.role !== 'SUPER_ADMIN' && isLicenseLockedOut(primaryLic)) {
    logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'LOGIN_LOCKED_OUT', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Blocked login due to clinic license Hard Lockout` });
    bad(403, 'Software License Expired or Suspended (Hard Lockout). Non-Owner logins are blocked until the Practice Owner renews the clinic license key.');
  }

  const mfaEnabled = Number(row.mfa_enabled) === 1 && Boolean(row.mfa_secret);
  if (ctx.nativeLogin) {
    requireFieldClinician(row);
    if (!mfaEnabled) bad(403, 'Set up staff MFA on the clinical website before signing in here.', 'MFA_ENROLLMENT_REQUIRED');
    checkNativeClinic(row);
    return { mfa_required: true, mfa_challenge: makeMfaChallengeToken(row.id, 'native-mfa') };
  }
  if (requiresStaffMfa(row) && !mfaEnabled) {
    logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'MFA_ENROLLMENT_REQUIRED', required: true });
    return startMfaEnrollment(row, ctx);
  }
  if (mfaEnabled) {
    const mfaCode = String(b.mfa_code || '').trim();
    if (!mfaCode) {
      return {
        mfa_required: true,
        mfa_challenge: makeMfaChallengeToken(row.id),
        email: row.email,
        name: row.name,
        message: 'Enter your 6-digit authenticator code (or one-time recovery code) to complete sign-in.'
      };
    }
    checkRateLimit(`mfa:${row.id}`, 10, 60000);
    if (!verifyLoginFactor(row, mfaCode)) {
      logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'MFA_FAILED', outcome: 'DENIED', ip_address: ctx.ip, user_agent: ctx.userAgent });
      bad(401, 'Invalid 2FA verification code.');
    }
  }

  const fbUid = (fbAuth && fbAuth.localId) || row.firebase_uid || FB.generateFirebaseUid(emailClean);
  if (!row.firebase_uid && fbUid) {
    try { run('UPDATE users SET firebase_uid=? WHERE id=?', fbUid, row.id); } catch (e) {}
  }

  const tok = makeToken(row.id, ctx, { mfaVerified: mfaEnabled });
  ctx.setCookie = buildAuthCookies(tok, liveFirebaseAuthed ? fbAuth.refreshToken : null, ctx);
  const userClinicId = getUserClinicId(row);
  const clinicRec = userClinicId ? get('SELECT id,name,plan_tier,onboarding_status,baa_status FROM clinics WHERE id=?', userClinicId) : null;
  logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'LOGIN_SUCCESS', required: true, ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Authenticated ${row.role} (${row.email}) on clinic #${userClinicId}` });
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    clinic_id: userClinicId,
    clinic_name: clinicRec ? clinicRec.name : (row.role === 'SUPER_ADMIN' ? 'EBA Platform HQ' : 'Effective Behavioral Approach'),
    onboarding_status: clinicRec ? clinicRec.onboarding_status : 'active',
    baa_status: clinicRec ? clinicRec.baa_status : 'executed',
    is_platform_admin: isPlatformAdmin(row),
    mfa_enabled: Boolean(Number(row.mfa_enabled) === 1),
    mfa_enrollment_required: false,
    firebase_uid: fbUid,
    firebase_live: liveFirebaseAuthed,
    active_sessions: listOpenSessionsForUser(row),
    firebase: FB.getFirebaseStatus(db)
  };
}
route('POST', '/api/login', passwordLogin, { public: true });

function completeMfaLogin(u, b, _p, ctx) {
  const challenge = String((b && b.mfa_challenge) || '').trim();
  const code = String((b && b.code) || '').trim();
  const purpose = ctx.nativeLogin ? 'native-mfa' : 'mfa';
  const uid = readMfaChallengeToken(challenge, purpose);
  if (!uid) bad(401, 'MFA challenge expired or invalid. Please sign in again.');
  checkRateLimit(`mfa:${uid}`, 10, 60000);
  const row = get('SELECT * FROM users WHERE id=?', uid);
  if (!row || !Number(row.mfa_enabled) || !row.mfa_secret) bad(400, 'MFA is not active on this account.');
  if (String(row.status || 'active') === 'disabled') {
    bad(403, 'This account has been deactivated by your clinic administrator.');
  }

  if (ctx.nativeLogin) {
    requireFieldClinician(row);
    checkNativeClinic(row);
  }
  const factor = verifyLoginFactor(row, code);
  if (!factor || !consumeMfaChallengeToken(challenge, purpose)) {
    logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'MFA_FAILED', outcome: 'DENIED', ip_address: ctx.ip, user_agent: ctx.userAgent });
    bad(401, 'Invalid or already used authenticator or recovery code.');
  }
  const usedRecovery = factor === 'recovery code';
  if (ctx.nativeLogin) {
    logAudit(row, { entity_type: 'auth', action: 'NATIVE_MFA_LOGIN', required: true, ip_address: ctx.ip, user_agent: ctx.userAgent });
    return deviceSessions.issue(parseTokenParts(makeToken(row.id, ctx, { mfaVerified: true })).jti);
  }
  const tok = makeToken(row.id, ctx, { mfaVerified: true });
  ctx.setCookie = buildAuthCookies(tok, null, ctx);
  const userClinicId = getUserClinicId(row);
  const clinicRec = userClinicId ? get('SELECT id,name,plan_tier,onboarding_status,baa_status FROM clinics WHERE id=?', userClinicId) : null;
  logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'MFA_LOGIN_SUCCESS', required: true, ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Completed 2FA sign-in (${usedRecovery ? 'recovery code' : 'TOTP'}) for ${row.email}` });
  return {
    ok: true,
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    clinic_id: userClinicId,
    clinic_name: clinicRec ? clinicRec.name : (row.role === 'SUPER_ADMIN' ? 'EBA Platform HQ' : 'Effective Behavioral Approach'),
    onboarding_status: clinicRec ? clinicRec.onboarding_status : 'active',
    baa_status: clinicRec ? clinicRec.baa_status : 'executed',
    is_platform_admin: isPlatformAdmin(row),
    mfa_enabled: true,
    mfa_enrollment_required: false,
    used_recovery_code: usedRecovery,
    active_sessions: listOpenSessionsForUser(row)
  };
}
route('POST', '/api/auth/mfa/verify', completeMfaLogin, { public: true });

route('GET', '/api/auth/mfa/status', (u) => {
  const row = get('SELECT id,role,mfa_enabled,mfa_recovery_hashes FROM users WHERE id=?', u.id);
  const hashes = parse(row && row.mfa_recovery_hashes) || [];
  return {
    enabled: Boolean(row && Number(row.mfa_enabled) === 1),
    recoveryCodesRemaining: hashes.length,
    recommendedForRole: ['SUPER_ADMIN', 'OWNER', 'ADMIN', 'BCBA'].includes(u.role)
  };
});

route('POST', '/api/auth/mfa/setup', (u) => {
  const secret = MFA.generateMfaSecret(20);
  const encryptedSecret = MFA.encryptMfaSecret(secret, MFA_ENC_KEY);
  if (requiresStaffMfa(u)) {
    const result = run('UPDATE users SET mfa_secret=? WHERE id=? AND mfa_enabled=0', encryptedSecret, u.id);
    if (result.changes !== 1) bad(409, 'MFA is already active. Contact your clinic administrator for recovery.');
  } else {
    run('UPDATE users SET mfa_secret=?, mfa_enabled=0 WHERE id=?', encryptedSecret, u.id);
  }
  const otpauthUrl = MFA.buildOtpAuthUri({ issuer: 'Effective Behavioral Approach', email: u.email, secret });
  logAudit(u, { entity_type: 'user_mfa', entity_id: u.id, action: 'MFA_SETUP_INITIATED', details: `Generated pending RFC 6238 TOTP secret for ${u.email}` });
  return { ok: true, secret, otpauthUrl, issuer: 'Effective Behavioral Approach', account: u.email };
});

route('POST', '/api/auth/mfa/enable', (u, b, _p, ctx) => {
  const code = String((b && b.code) || '').trim();
  const row = get('SELECT * FROM users WHERE id=?', u.id);
  if (!row || !row.mfa_secret) bad(400, 'Run MFA setup first to generate your authenticator secret.');
  const plainMfaSecret = MFA.decryptMfaSecret(row.mfa_secret, MFA_ENC_KEY);
  const { codes, hashes } = MFA.generateRecoveryCodes(8);
  if (!plainMfaSecret) bad(400, 'Run MFA setup again to generate a new authenticator secret.');
  if (requiresStaffMfa(u)) {
    checkRateLimit(`mfa:${u.id}`, 10, 60000);
    const step = MFA.matchTotpStep(plainMfaSecret, code);
    if (step === null) bad(400, 'Verification code did not match. Confirm device clock and try again.');
    const result = run('UPDATE users SET mfa_enabled=1, mfa_recovery_hashes=?, mfa_last_step=? WHERE id=? AND mfa_enabled=0 AND mfa_secret=?',
      JSON.stringify(hashes), step, u.id, row.mfa_secret);
    if (result.changes !== 1) bad(409, 'MFA setup changed. Sign in again to continue.');
    ctx.setCookie = buildAuthCookies(makeToken(u.id, ctx, { mfaVerified: true }), null, ctx);
    run('UPDATE user_sessions SET revoked_at=? WHERE jti=?', new Date().toISOString(), ctx.jti);
  } else {
    if (!MFA.verifyTotp(plainMfaSecret, code, { userKey: `enable:${u.id}` })) bad(400, 'Verification code did not match. Confirm device clock and try again.');
    run('UPDATE users SET mfa_enabled=1, mfa_recovery_hashes=? WHERE id=?', JSON.stringify(hashes), u.id);
  }
  logAudit(u, { entity_type: 'user_mfa', entity_id: u.id, action: 'MFA_ENABLED', details: `Enabled 2FA (TOTP) with 8 recovery codes for ${u.email}` });
  return { ok: true, enabled: true, recoveryCodes: codes };
});

route('POST', '/api/auth/mfa/disable', (u, b) => {
  if (requiresStaffMfa(u)) bad(403, 'Staff MFA is required. Contact your clinic administrator for recovery.');
  const password = String((b && b.password) || '');
  const code = String((b && b.code) || '').trim();
  const row = get('SELECT * FROM users WHERE id=?', u.id);
  if (!row || !verify(password, row.pw)) bad(401, 'Current password is required to disable 2FA.');
  if (Number(row.mfa_enabled) === 1 && row.mfa_secret) {
    const hashes = parse(row.mfa_recovery_hashes) || [];
    const plainMfaSecret = MFA.decryptMfaSecret(row.mfa_secret, MFA_ENC_KEY);
    const okTotp = MFA.verifyTotp(plainMfaSecret, code, { userKey: `disable:${u.id}` });
    const okRec = MFA.consumeRecoveryCode(code, hashes).matched;
    if (!okTotp && !okRec) bad(401, 'Valid authenticator code or recovery code required to disable 2FA.');
  }
  run('UPDATE users SET mfa_enabled=0, mfa_secret=?, mfa_recovery_hashes=?, mfa_last_step=0 WHERE id=?', '', '[]', u.id);
  logAudit(u, { entity_type: 'user_mfa', entity_id: u.id, action: 'MFA_DISABLED', details: `Disabled 2FA for ${u.email}` });
  return { ok: true, enabled: false };
});

route('POST', '/api/auth/change-password', (u, b, _p, ctx) => {
  const currentPassword = String((b && b.current_password) || '');
  const newPassword = String((b && b.new_password) || '');
  const row = get('SELECT * FROM users WHERE id=?', u.id);
  if (!row || !verify(currentPassword, row.pw)) {
    bad(401, 'Current password is incorrect.');
  }
  const pwCheck = MFA.validatePasswordStrength(newPassword, PRODUCTION_MODE);
  if (!pwCheck.ok) bad(400, pwCheck.error);
  if (verify(newPassword, row.pw)) bad(400, 'New password must be different from your current password.');
  const nowIso = new Date().toISOString();
  run('UPDATE users SET pw=?, password_updated_at=? WHERE id=?', hash(newPassword), nowIso, u.id);
  // Revoke all other active sessions on password change
  const others = all('SELECT jti,revoked_at FROM user_sessions WHERE user_id=?', u.id);
  others.forEach((s) => {
    if (!s.revoked_at && (!ctx || s.jti !== ctx.jti)) {
      run('UPDATE user_sessions SET revoked_at=? WHERE jti=?', nowIso, s.jti);
    }
  });
  logAudit(u, { entity_type: 'auth', entity_id: u.id, action: 'CHANGE_PASSWORD', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Changed password for ${u.email} and revoked other sessions` });
  return { ok: true };
});

route('POST', '/api/auth/register', async (u, b, p, ctx) => {
  const name = String(b.name || '').trim();
  const email = String(b.email || '').trim().toLowerCase();
  const password = String(b.password || '');
  const inviteToken = String(b.invite_token || '').trim();
  checkRateLimit(`register:${email || 'anon'}`, 12, 60000);

  let inviteRow = null;
  if (inviteToken) {
    inviteRow = findInviteByToken(inviteToken);
    if (!inviteRow) bad(404, 'Invalid or unknown clinic invitation token.');
    if (inviteRow.accepted_at) bad(409, 'This invitation link has already been used.');
    if (inviteRow.expires_at && new Date(inviteRow.expires_at).getTime() < Date.now()) {
      bad(410, 'This clinic invitation link has expired. Ask your Practice Owner to resend it.');
    }
    if (email && inviteRow.email && email !== String(inviteRow.email).toLowerCase()) {
      bad(403, `This invitation was issued for ${inviteRow.email}.`);
    }
  } else if (PRODUCTION_MODE) {
    bad(403, 'Self-registration in production requires a clinic staff invitation link or new clinic checkout subscription.');
  }

  const effEmail = inviteRow ? String(inviteRow.email).toLowerCase() : email;
  const effName = name || (inviteRow && inviteRow.name) || '';
  const requestedRole = String(b.role || '').toUpperCase();

  // Security guardrail: never allow public self-registration as SUPER_ADMIN, OWNER, or ADMIN without an invite
  let role = 'BCBA';
  let targetClinicId = 1;
  if (inviteRow) {
    role = ['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER', 'PARENT'].includes(String(inviteRow.role || '').toUpperCase())
      ? String(inviteRow.role).toUpperCase()
      : 'RBT';
    targetClinicId = Number(inviteRow.clinic_id) || 1;
  } else {
    if (['SUPER_ADMIN', 'OWNER', 'ADMIN'].includes(requestedRole) && !isPlatformAdmin(u)) {
      bad(403, 'Privileged roles (Owner/Admin/Super-Admin) cannot be self-assigned. Accept a verified clinic invitation.');
    }
    const demoAllowedRoles = ['BCBA', 'RBT', 'PARENT'];
    role = demoAllowedRoles.includes(requestedRole) ? requestedRole : 'BCBA';
    targetClinicId = 1;
  }

  if (!effName) bad(400, 'Full name is required');
  if (!effEmail || !effEmail.includes('@')) bad(400, 'Valid email address is required');
  const pwCheck = MFA.validatePasswordStrength(password, PRODUCTION_MODE);
  if (!pwCheck.ok) bad(400, pwCheck.error);

  const existing = get('SELECT * FROM users WHERE email=?', effEmail);
  if (existing) bad(409, 'An account with this email already exists. Please sign in.');

  // Enforce clinic seat cap for clinical/admin invites
  if (inviteRow && ['BCBA', 'RBT', 'ADMIN', 'BILLER'].includes(role)) {
    const cLic = getClinicLicense(targetClinicId);
    if (cLic) {
      const clinicSeats = all('SELECT id,role,clinic_id,status FROM users').filter((usr) =>
        (Number(usr.clinic_id) || 1) === targetClinicId && String(usr.status || 'active') !== 'disabled' && ['BCBA', 'RBT', 'ADMIN', 'OWNER'].includes(usr.role)
      ).length;
      if (clinicSeats >= Number(cLic.max_seats)) {
        bad(403, `Clinic seat cap reached (${cLic.max_seats} max seats). Practice Owner must upgrade seats before adding staff.`);
      }
    }
  }

  const fbAuth = (PRODUCTION_MODE || DB_ENGINE === 'postgres')
    ? { fallback: true }
    : await FB.firebaseAuthRequest('accounts:signUp', { email: effEmail, password, displayName: effName });
  if (fbAuth && fbAuth.error) {
    if (fbAuth.error === 'EMAIL_EXISTS') bad(409, 'This email is already registered in Firebase Auth. Please sign in.');
    if (fbAuth.error === 'WEAK_PASSWORD') bad(400, 'Password must be at least 6 characters.');
    if (fbAuth.error === 'INVALID_EMAIL') bad(400, 'Please enter a valid email address.');
    if (fbAuth.error === 'TOO_MANY_ATTEMPTS_TRY_LATER') bad(429, 'Too many signup attempts. Please try again shortly.');
    bad(400, 'Unable to register account with Firebase Auth.');
  }

  const liveFirebaseAuthed = Boolean(fbAuth && !fbAuth.fallback && fbAuth.idToken && fbAuth.localId);
  const fbUid = (fbAuth && fbAuth.localId) || FB.generateFirebaseUid(effEmail);
  const nowIso = new Date().toISOString();
  const pwHash = hash(password);

  const r = run(
    'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
    effName, effEmail, pwHash, role, fbUid, nowIso, targetClinicId
  );
  const uid = Number(r.lastInsertRowid);

  if (inviteRow) {
    run('UPDATE staff_invites SET accepted_at=? WHERE id=?', nowIso, inviteRow.id);
  }

  // Automatically assign demo clients ONLY in demo mode on clinic 1 so demo RBTs can immediately try sessions
  if (role === 'RBT' && DEMO_MODE && targetClinicId === 1) {
    const clientsList = all('SELECT id,clinic_id FROM clients').filter((c) => (Number(c.clinic_id) || 1) === 1);
    clientsList.forEach((c) => {
      if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', c.id, uid)) {
        run('INSERT INTO assignments VALUES(?,?)', c.id, uid);
      }
    });
    const firstClient = clientsList[0];
    if (firstClient) {
      const day = getLocalDate();
      run('INSERT INTO appointments(client_id,user_id,start,end,role,setting) VALUES(?,?,?,?,?,?)',
        firstClient.id, uid, `${day}T10:00`, `${day}T12:00`, 'RBT', 'Clinic');
    }
  }

  logAudit({ id: uid, name: effName, role }, { entity_type: 'user', entity_id: uid, action: 'FIREBASE_REGISTER_USER', details: `Registered ${role} account ${effEmail} on clinic #${targetClinicId} (Firebase UID: ${fbUid})` });
  const snap = FB.saveVaultSnapshot(db);

  let firestoreProfileSaved = false;
  let firestoreDataSaved = false;
  if (liveFirebaseAuthed) {
    const profRes = await FB.firestoreUpsertUserProfile(fbAuth.idToken, {
      uid: fbUid,
      name: effName,
      email: effEmail,
      role,
      clinicId: targetClinicId,
      createdAt: nowIso,
      updatedAt: nowIso,
      isCreate: true
    });
    firestoreProfileSaved = Boolean(profRes && profRes.ok);

    if (role !== 'PARENT' && snap && !PRODUCTION_MODE) {
      const remoteSnap = await FB.firestorePullSnapshot(fbAuth.idToken, { role });
      if (remoteSnap && typeof db.mergeSnapshot === 'function') {
        db.mergeSnapshot(remoteSnap);
      }
      const mergedSnap = FB.saveVaultSnapshot(db) || snap;
      const pushRes = await FB.firestorePushSnapshot(fbAuth.idToken, mergedSnap, {
        updatedBy: effEmail,
        clinicId: targetClinicId,
        role
      });
      firestoreDataSaved = Boolean(pushRes && pushRes.ok);
      cloudHydrated = true;
    }
  }

  if (requiresStaffMfa({ role })) return startMfaEnrollment({ id: uid, email: effEmail, role }, ctx);
  const tok = makeToken(uid, ctx);
  ctx.setCookie = buildAuthCookies(tok, liveFirebaseAuthed ? fbAuth.refreshToken : null, ctx);
  const signedVaultUser = ALLOW_CLIENT_VAULT && !['SUPER_ADMIN', 'OWNER', 'ADMIN'].includes(role)
    ? signVaultUser({ id: uid, name: effName, email: effEmail, pw: pwHash, role, clinic_id: targetClinicId, firebase_uid: fbUid, created_at: nowIso })
    : undefined;
  return {
    ok: true,
    id: uid,
    name: effName,
    email: effEmail,
    role,
    clinic_id: targetClinicId,
    firebase_uid: fbUid,
    firebase_connected: true,
    firebase_live: liveFirebaseAuthed,
    firestore_profile_saved: firestoreProfileSaved,
    firestore_data_saved: firestoreDataSaved,
    firebase: FB.getFirebaseStatus(db),
    ...(signedVaultUser ? { vaultUser: signedVaultUser } : {})
  };
}, { public: true });

route('POST', '/api/auth/password-reset', async (u, b, _p, ctx) => {
  const email = String((b && b.email) || '').trim().toLowerCase();
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    bad(400, 'Please enter a valid email address.');
  }
  checkRateLimit(`pwreset:${email}`, 8, 60000);
  if (PRODUCTION_MODE || DB_ENGINE === 'postgres') {
    const existingProd = get('SELECT id,name,role,clinic_id FROM users WHERE email=?', email);
    if (existingProd) {
      logAudit(existingProd, {
        clinic_id: getUserClinicId(existingProd),
        entity_type: 'user',
        entity_id: existingProd.id,
        action: 'PASSWORD_RESET_REQUESTED',
        ip_address: ctx && ctx.ip,
        user_agent: ctx && ctx.userAgent,
        details: `Password reset requested for ${email} (production admin-issued link required)`
      });
    }
    return {
      ok: true,
      managedByClinicAdmin: true,
      message: 'For HIPAA security, production password resets are issued via a 30-minute encrypted link by your Practice Owner or Clinic Administrator.'
    };
  }
  const res = await FB.firebaseSendPasswordResetEmail(email);
  if (res && !res.ok) {
    if (res.error === 'INVALID_EMAIL') bad(400, 'Please enter a valid email address.');
    if (res.error === 'TOO_MANY_ATTEMPTS_TRY_LATER' || res.error === 'RESET_PASSWORD_EXCEED_LIMIT') {
      bad(429, 'Too many password reset requests. Please wait a few minutes and try again.');
    }
    if (res.error === 'AUTH_EMAIL_NOT_CONFIGURED') {
      bad(503, 'Password reset email delivery is not configured on this server yet. Please contact your clinic administrator.');
    }
    bad(503, 'Unable to send password reset email right now. Please try again shortly.');
  }
  const existing = get('SELECT id,name,role FROM users WHERE email=?', email);
  if (existing) {
    logAudit(existing, {
      entity_type: 'user',
      entity_id: existing.id,
      action: 'FIREBASE_PASSWORD_RESET_REQUEST',
      details: `Password reset email requested for ${email}`
    });
  }
  return {
    ok: true,
    message: 'If an account is registered for that email, a password reset link has been sent. Check your inbox and Spam/Junk folder.'
  };
}, { public: true });

function inspectPasswordResetToken(rawToken, ctx) {
  checkRateLimit(`pwreset_get:${(ctx && ctx.ip) || 'anon'}`, 15, 60000);
  const clean = String(rawToken || '').trim();
  if (!clean) bad(404, 'Reset token is required.');
  const tokenHash = crypto.createHash('sha256').update(clean).digest('hex');
  const row = get('SELECT * FROM password_reset_tokens WHERE token_hash=?', tokenHash);
  if (!row) bad(404, 'Invalid or unknown password reset link.');
  if (row.used_at) bad(409, 'This password reset link has already been used.');
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    bad(410, 'This password reset link has expired. Ask your clinic administrator for a new link.');
  }
  const usr = get('SELECT id,name,email,role,status FROM users WHERE id=?', row.user_id);
  if (!usr) bad(404, 'Account not found.');
  if (String(usr.status || 'active') === 'disabled') bad(403, 'This account has been deactivated by your clinic administrator.');
  return {
    ok: true,
    email: usr.email,
    name: usr.name,
    strongPasswordRequired: PRODUCTION_MODE,
    expiresAt: row.expires_at
  };
}
function confirmPasswordResetToken(rawToken, newPasswordRaw, ctx) {
  checkRateLimit(`pwreset_confirm:${(ctx && ctx.ip) || 'anon'}`, 10, 60000);
  const clean = String(rawToken || '').trim();
  if (!clean) bad(404, 'Reset token is required.');
  const tokenHash = crypto.createHash('sha256').update(clean).digest('hex');
  const row = get('SELECT * FROM password_reset_tokens WHERE token_hash=?', tokenHash);
  if (!row) bad(404, 'Invalid or unknown password reset link.');
  if (row.used_at) bad(409, 'This password reset link has already been used.');
  if (row.expires_at && new Date(row.expires_at).getTime() < Date.now()) {
    bad(410, 'This password reset link has expired. Ask your clinic administrator for a new link.');
  }
  const usr = get('SELECT * FROM users WHERE id=?', row.user_id);
  if (!usr) bad(404, 'Account not found.');
  if (String(usr.status || 'active') === 'disabled') bad(403, 'This account has been deactivated by your clinic administrator.');
  const newPassword = String(newPasswordRaw || '');
  const pwCheck = MFA.validatePasswordStrength(newPassword, PRODUCTION_MODE);
  if (!pwCheck.ok) bad(400, pwCheck.error);
  const nowIso = new Date().toISOString();
  run('UPDATE users SET pw=?, password_updated_at=? WHERE id=?', hash(newPassword), nowIso, usr.id);
  run('UPDATE password_reset_tokens SET used_at=? WHERE token_hash=?', nowIso, tokenHash);
  run('UPDATE user_sessions SET revoked_at=? WHERE user_id=?', nowIso, usr.id);
  logAudit(usr, {
    clinic_id: getUserClinicId(usr),
    entity_type: 'auth',
    entity_id: usr.id,
    action: 'COMPLETE_PASSWORD_RESET',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Completed single-use password reset for ${usr.email} and revoked all existing sessions`
  });
  return { ok: true, email: usr.email };
}

route('POST', '/api/auth/password-reset/inspect', (_u, b, _p, ctx) => {
  return inspectPasswordResetToken(b && b.token, ctx);
}, { public: true });

route('POST', '/api/auth/password-reset/confirm', (_u, b, _p, ctx) => {
  return confirmPasswordResetToken(b && b.token, b && b.password, ctx);
}, { public: true });

route('GET', '/api/auth/password-reset/:token', (_u, _b, p, ctx) => {
  if (PRODUCTION_MODE) bad(410, 'URL-path reset tokens are disabled in HIPAA production mode. Use POST /api/auth/password-reset/inspect.');
  return inspectPasswordResetToken(p.token, ctx);
}, { public: true });

route('POST', '/api/auth/password-reset/:token/confirm', (_u, b, p, ctx) => {
  if (PRODUCTION_MODE) bad(410, 'URL-path reset tokens are disabled in HIPAA production mode. Use POST /api/auth/password-reset/confirm.');
  return confirmPasswordResetToken(p.token, b && b.password, ctx);
}, { public: true });

route('POST', '/api/auth/firebase', async (u, b, p, ctx) => {
  // SECURITY: Disabled in HIPAA production mode (prevents unverified Firebase IdP account linking and MFA bypass).
  if (PRODUCTION_MODE || DB_ENGINE === 'postgres') {
    bad(403, 'Firebase token exchange is disabled in HIPAA production mode. Sign in with your clinic credentials and 2FA.');
  }
  checkRateLimit(`fbauth:${(ctx && ctx.ip) || 'anon'}`, 20, 60000);
  const idToken = String((b && b.idToken) || '').trim();
  if (!idToken) bad(401, 'Verified Firebase ID token is required.');
  const verified = await FB.verifyFirebaseIdToken(idToken);
  if (!verified || !verified.ok || !verified.email) {
    bad(401, verified.error || 'Invalid or expired Firebase ID token.');
  }
  // SECURITY: Require verified email and previously bound Firebase UID (never auto-link by email alone)
  if (!verified.emailVerified) {
    bad(403, 'Firebase email address must be verified before signing in.');
  }
  const email = verified.email;
  const row = get('SELECT * FROM users WHERE email=?', email);
  if (!row) {
    bad(403, 'No provisioned clinic account found for this verified email. Please sign up via clinic checkout or accept a staff invitation.');
  }
  if (row.role === 'SUPER_ADMIN') {
    bad(403, 'Platform Super-Admin cannot authenticate via Firebase token exchange.');
  }
  if (!row.firebase_uid || String(row.firebase_uid).startsWith('fb_') || !MFA.timingSafeEqualStr(row.firebase_uid, verified.uid)) {
    bad(403, 'Account is not linked to this verified Firebase identity. Sign in with email and password.');
  }
  const primaryLic = getEffectiveLicenseForUser(row);
  if (row.role !== 'OWNER' && row.role !== 'SUPER_ADMIN' && isLicenseLockedOut(primaryLic)) {
    bad(403, 'Software License Expired or Suspended (Hard Lockout).');
  }
  // SECURITY: Enforce HIPAA TOTP MFA identically to /api/login (never allow Firebase token exchange to bypass 2FA)
  if (Number(row.mfa_enabled) === 1 && row.mfa_secret) {
    return {
      mfa_required: true,
      mfa_challenge: makeMfaChallengeToken(row.id),
      email: row.email,
      name: row.name,
      message: 'Enter your 6-digit authenticator code (or one-time recovery code) to complete sign-in.'
    };
  }
  const tok = makeToken(row.id, ctx);
  ctx.setCookie = buildAuthCookies(tok, null, ctx);
  const userClinicId = getUserClinicId(row);
  logAudit(row, { entity_type: 'auth', entity_id: row.id, action: 'FIREBASE_LOGIN_SUCCESS', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Verified Firebase login for ${row.email}` });
  return {
    ok: true,
    id: row.id,
    name: row.name,
    email: row.email,
    role: row.role,
    clinic_id: userClinicId,
    is_platform_admin: isPlatformAdmin(row),
    firebase_uid: verified.uid,
    firebase: FB.getFirebaseStatus(db)
  };
}, { public: true });

route('GET', '/api/health', (u, _b, _p, ctx) => {
  let dbHealthy = true;
  let dbInfo = null;
  try {
    if (typeof db.healthCheck === 'function') {
      dbInfo = db.healthCheck();
      if (PRODUCTION_MODE) get('SELECT id FROM audit_logs LIMIT 1');
    } else {
      get('SELECT 1 x');
    }
  } catch {
    dbHealthy = false;
    ctx.statusCode = 503;
  }
  const isSa = Boolean(u && isPlatformAdmin(u));
  return {
    ok: dbHealthy,
    status: dbHealthy ? 'healthy' : 'degraded',
    productionMode: PRODUCTION_MODE,
    build: EBA_SERVER_BUILD,
    hipaa: {
      idleTimeoutMinutes: HIPAA_IDLE_TIMEOUT_MIN,
      mfaSupported: true,
      clientVaultDisabled: !ALLOW_CLIENT_VAULT,
      auditLogImmutable: DB_ENGINE === 'postgres',
      strongPasswordPolicy: PRODUCTION_MODE
    },
    ...(isSa ? {
      dbEngine: DB_ENGINE,
      persistentStorage: Boolean(db.isPersistent),
      uptimeSec: Math.round((Date.now() - SERVER_STARTED_AT) / 1000),
      ...(dbInfo && dbInfo.db_name ? { database: dbInfo.db_name } : {})
    } : {})
  };
}, { public: true });

route('GET', '/api/config/public', () => ({
  productionMode: PRODUCTION_MODE,
  demoMode: DEMO_MODE,
  superAdminDemoVisible: ALLOW_DEMO_SUPER_ADMIN,
  superAdminConfigured: SUPER_ADMIN_ENV_CONFIGURED || ALLOW_DEMO_SUPER_ADMIN,
  persistentStorage: Boolean(db.isPersistent),
  allowClientVault: ALLOW_CLIENT_VAULT,
  hipaaIdleTimeoutMin: HIPAA_IDLE_TIMEOUT_MIN,
  mfaSupported: true,
  paymentsEnabled: false,
  tiers: G.LICENSE_TIERS,
  build: EBA_SERVER_BUILD
}), { public: true });

route('GET', '/api/firebase/status', (u) => {
  if (!u) bad(401, 'Login required');
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const status = FB.getFirebaseStatus(db);
  return {
    enabled: !PRODUCTION_MODE && status.enabled,
    connected: !PRODUCTION_MODE && status.connected,
    configured: status.configured,
    firestoreEnabled: !PRODUCTION_MODE && status.firestoreEnabled,
    projectId: status.projectId,
    lastSyncedAt: status.lastSyncedAt,
    syncStatus: status.syncStatus,
    config: FB.getPublicFirebaseConfig()
  };
});

route('POST', '/api/firebase/config', (u, b) => {
  needPlatformAdmin(u);
  const nextCfg = FB.setFirebaseConfig(b || {});
  logAudit(u, { entity_type: 'firebase_config', entity_id: 1, action: 'UPDATE_FIREBASE_CONFIG', details: `Updated Firebase project configuration (${nextCfg.projectId})` });
  return {
    ok: true,
    ...FB.getFirebaseStatus(db),
    config: FB.getPublicFirebaseConfig()
  };
});

route('POST', '/api/firebase/sync', async (u, b, _p, ctx) => {
  // SECURITY: Strictly disabled in HIPAA production / PostgreSQL mode; sandbox-only with HMAC-verified snapshots
  if (!u) bad(401, 'Login required');
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (!ALLOW_CLIENT_VAULT || PRODUCTION_MODE || DB_ENGINE === 'postgres') {
    bad(403, 'Firebase vault sync is disabled in HIPAA production mode.');
  }
  const effUser = u;
  const action = String((b && b.action) || 'pull').toLowerCase();

  if ((action === 'push' || action === 'merge') && b && b.snapshot && typeof b.snapshot === 'object') {
    if (!verifyVaultPayload(b.snapshot)) {
      logAudit(effUser, { entity_type: 'vault_sync', action: 'UNSIGNED_VAULT_REJECTED', outcome: 'DENIED', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Rejected unsigned or tampered vault snapshot (${action}) from ${effUser.email}` });
      bad(403, 'Invalid or tampered vault snapshot signature.');
    }
    const cleanSnap = sanitizeSnapshotForMerge(b.snapshot);
    if (action === 'push') {
      db.importSnapshot(cleanSnap);
    } else if (typeof db.mergeSnapshot === 'function') {
      db.mergeSnapshot(cleanSnap);
    } else {
      db.importSnapshot(cleanSnap);
    }
    enforceSuperAdminPolicy();
    FB.saveVaultSnapshot(db);
  }

  // Bidirectional Cloud Firestore synchronization when an authenticated clinician Firebase session is active
  let cloudSyncResult = null;
  const idToken = await FB.getValidIdToken({
    uid: effUser.firebase_uid,
    email: effUser.email,
    refreshToken: ctx && ctx.fbt
  });
  const canSyncCloud = Boolean(idToken && effUser.role !== 'PARENT');

  if (canSyncCloud && (action === 'pull' || action === 'merge')) {
    const remoteSnap = await FB.firestorePullSnapshot(idToken, { role: effUser.role });
    if (remoteSnap && typeof db.mergeSnapshot === 'function') {
      db.mergeSnapshot(sanitizeSnapshotForMerge(remoteSnap));
      enforceSuperAdminPolicy();
      cloudHydrated = true;
    }
  }

  let snap = FB.saveVaultSnapshot(db) || (db.exportSnapshot ? db.exportSnapshot() : null);
  const safeClientSnap = stripSuperAdminFromClientSnapshot(snap);

  if (b && b.proxyUrl) {
    const pUrl = new URL(String(b.proxyUrl), 'http://x');
    const pMethod = String(b.proxyMethod || 'GET').toUpperCase();
    if (!pUrl.pathname.startsWith('/api/') || pUrl.pathname === '/api/firebase/sync') {
      bad(400, 'Invalid proxy target');
    }
    for (const r of routes) {
      if (r.m !== pMethod) continue;
      const m = r.re.exec(pUrl.pathname);
      if (!m) continue;
      const pCtx = {
        tok: ctx ? ctx.tok : null,
        jti: ctx ? ctx.jti : '',
        fbt: ctx ? ctx.fbt : null,
        query: Object.fromEntries(pUrl.searchParams.entries()),
        headers: (ctx && ctx.headers) || {},
        origin: (ctx && ctx.origin) || '',
        ip: (ctx && ctx.ip) || '',
        userAgent: (ctx && ctx.userAgent) || ''
      };
      const proxiedData = await r.fn(effUser, b.proxyBody || {}, m.groups || {}, pCtx);
      // Mirror HIPAA §164.312(b) PHI Read / Export Audit Trail on proxied requests
      if (pMethod === 'GET' && (/^\/api\/clients\/\d+(\/(export-csv|reauth-report|fba-report|billing-snapshot))?$/.test(pUrl.pathname) || /^\/api\/sessions\/\d+$/.test(pUrl.pathname))) {
        const pathParts = pUrl.pathname.split('/');
        const entId = Number(pathParts[3]) || null;
        const isExport = pUrl.pathname.includes('export-csv') || pUrl.pathname.includes('-report');
        logAudit(effUser, {
          client_id: pathParts[2] === 'clients' ? entId : (proxiedData && proxiedData.session ? proxiedData.session.client_id : null),
          session_id: pathParts[2] === 'sessions' ? entId : null,
          entity_type: pathParts[2] === 'sessions' ? 'session' : 'client',
          entity_id: entId,
          action: isExport ? 'PHI_EXPORT' : 'PHI_READ',
          phi_access: 1,
          ip_address: pCtx.ip,
          user_agent: pCtx.userAgent,
          details: `${effUser.role} accessed ${pUrl.pathname} (sandbox sync proxy)`
        });
      }
      const afterSnap = FB.saveVaultSnapshot(db) || snap;
      const safeAfterSnap = stripSuperAdminFromClientSnapshot(afterSnap);
      if (canSyncCloud && (action === 'push' || action === 'merge' || ['POST', 'PUT', 'PATCH', 'DELETE'].includes(pMethod)) && safeAfterSnap) {
        cloudSyncResult = await FB.firestorePushSnapshot(idToken, safeAfterSnap, {
          updatedBy: effUser.email,
          clinicId: getUserClinicId(effUser),
          role: effUser.role
        });
      }
      const fbStatus = FB.getFirebaseStatus(db);
      return {
        ok: true,
        action,
        proxied: true,
        data: proxiedData,
        syncedAt: (cloudSyncResult && cloudSyncResult.syncedAt) || fbStatus.lastSyncedAt,
        cloudSynced: Boolean(cloudSyncResult && cloudSyncResult.ok),
        firebase: fbStatus,
        snapshot: isPlatformAdmin(effUser) || getUserClinicId(effUser) === 1 ? safeAfterSnap : null
      };
    }
  }

  if (canSyncCloud && safeClientSnap && (action === 'push' || action === 'merge')) {
    cloudSyncResult = await FB.firestorePushSnapshot(idToken, safeClientSnap, {
      updatedBy: effUser.email,
      clinicId: getUserClinicId(effUser),
      role: effUser.role,
      forceAll: action === 'push'
    });
  }

  const fbStatus = FB.getFirebaseStatus(db);
  return {
    ok: true,
    action,
    syncedAt: (cloudSyncResult && cloudSyncResult.syncedAt) || fbStatus.lastSyncedAt,
    cloudSynced: Boolean(cloudSyncResult && cloudSyncResult.ok),
    writtenTables: (cloudSyncResult && cloudSyncResult.writtenTables) || 0,
    firebase: fbStatus,
    snapshot: isPlatformAdmin(effUser) || getUserClinicId(effUser) === 1 ? safeClientSnap : null
  };
});

route('POST', '/api/logout', (u, b, p, ctx) => {
  if (ctx && ctx.jti) {
    try { run('UPDATE user_sessions SET revoked_at=? WHERE jti=?', new Date().toISOString(), ctx.jti); } catch (e) {}
  }
  if (u) {
    FB.clearFirebaseSession({ email: u.email, uid: u.firebase_uid });
    logAudit(u, { entity_type: 'auth', entity_id: u.id, action: 'LOGOUT', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `${u.email} signed out and revoked session` });
  }
  const isHttps = ON_VERCEL || PRODUCTION_MODE || (ctx && String(ctx.origin || '').startsWith('https://'));
  const sec = isHttps ? '; Secure' : '';
  ctx.setCookie = [
    `tok=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/${sec}`,
    `fbt=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/${sec}`,
    `ebs=; HttpOnly; SameSite=Lax; Max-Age=0; Path=/${sec}`
  ];
  ctx.extraHeaders = { 'Clear-Site-Data': '"cache", "storage"' };
  return {};
});
route('GET', '/api/me', (u, _b, _p, ctx) => {
  if (ctx.mfaEnrollment) return { id: u.id, email: u.email, role: u.role, mfa_enrollment_required: true };
  const userClinicId = getUserClinicId(u);
  const clinicRec = userClinicId ? get('SELECT id,name,plan_tier,onboarding_status,baa_status,require_mfa FROM clinics WHERE id=?', userClinicId) : null;
  const uFull = get('SELECT mfa_enabled,status FROM users WHERE id=?', u.id);
  return {
    id: u.id,
    name: u.name,
    email: u.email,
    role: u.role,
    clinic_id: userClinicId,
    clinic_name: clinicRec ? clinicRec.name : (u.role === 'SUPER_ADMIN' ? 'EBA Platform HQ' : 'Effective Behavioral Approach'),
    onboarding_status: clinicRec ? clinicRec.onboarding_status : 'active',
    baa_status: clinicRec ? clinicRec.baa_status : 'executed',
    require_mfa: clinicRec ? (Number(clinicRec.require_mfa) !== 0) : true,
    is_platform_admin: isPlatformAdmin(u),
    mfa_enabled: Boolean(uFull && Number(uFull.mfa_enabled) === 1),
    mfa_enrollment_required: false,
    hipaaIdleTimeoutMin: HIPAA_IDLE_TIMEOUT_MIN,
    dbEngine: DB_ENGINE,
    allowClientVault: ALLOW_CLIENT_VAULT,
    productionMode: PRODUCTION_MODE,
    demoMode: DEMO_MODE,
    firebase_uid: u.firebase_uid || '',
    active_sessions: listOpenSessionsForUser(u),
    sidebar_clients: listSidebarClientsForUser(u),
    firebase: FB.getFirebaseStatus(db)
  };
});

function rejectNativeSession() {
  bad(401, 'Your device session expired. Sign in again.', 'NATIVE_SIGN_IN_REQUIRED');
}

function requireNativeAccess(ctx) {
  if (!NATIVE_ENABLED) bad(404, 'Unknown endpoint');
  if (ctx.headers.cookie) bad(400, 'Use native session credentials for this endpoint.', 'INVALID_AUTH_TRANSPORT');
}

function checkNativeClinic(user) {
  const clinic = get('SELECT status FROM clinics WHERE id=?', getUserClinicId(user));
  if (!clinic || clinic.status !== 'active' || isLicenseLockedOut(getEffectiveLicenseForUser(user))) {
    bad(403, 'Your clinic has restricted access. Contact your clinic administrator.', 'CLINIC_ACCESS_RESTRICTED');
  }
}

function validateNativeUser(session) {
  const user = get('SELECT * FROM users WHERE id=?', session.user_id);
  if (!user || user.role !== 'RBT' || String(user.status || 'active') !== 'active' || Number(user.mfa_enabled) !== 1 ||
      !user.mfa_secret || getUserClinicId(user) !== Number(session.clinic_id)) rejectNativeSession();
  checkNativeClinic(user);
  return user;
}

const deviceSessions = createNativeSessions({ get, run, sign, idleTimeoutMs: HIPAA_IDLE_TIMEOUT_MS, rejectSession: rejectNativeSession });

route('POST', '/api/v1/native/login', (u, b, p, ctx) => {
  requireNativeAccess(ctx);
  return passwordLogin(u, { email: b.email, password: b.password }, p, { ...ctx, nativeLogin: true });
}, { public: true });

route('POST', '/api/v1/native/mfa', (u, b, p, ctx) => {
  requireNativeAccess(ctx);
  return completeMfaLogin(u, b, p, { ...ctx, nativeLogin: true });
}, { public: true });

route('POST', '/api/v1/native/refresh', (_u, b, _p, ctx) => {
  requireNativeAccess(ctx);
  checkRateLimit(`native-refresh:${ctx.ip}`, 90, 60000);
  return deviceSessions.refresh(b.refresh_token, validateNativeUser);
}, { public: true });

route('POST', '/api/v1/native/logout', (_u, b, _p, ctx) => {
  requireNativeAccess(ctx);
  deviceSessions.logout(b.refresh_token);
  return { ok: true };
}, { public: true });

function isFieldPath(pathname) {
  return /^\/api\/v1\/(?:me|clients|appointments|appointments\/\d+\/start|sessions\/active|sessions\/\d+(?:\/(?:pause|trials|behavior-events|abc|undo|end))?)$/.test(pathname);
}

function requireFieldClinician(user) {
  if (!user || user.role !== 'RBT') bad(403, 'This workspace is available to assigned RBTs.', 'FIELD_ROLE_REQUIRED');
}

function fieldPage(query, items) {
  const size = query.limit === undefined ? 25 : Number(query.limit);
  const cursor = query.after === undefined ? 0 : Number(query.after);
  if (!Number.isSafeInteger(size) || size < 1 || size > 100 || !Number.isSafeInteger(cursor) || cursor < 0) {
    bad(400, 'Use a limit from 1 to 100 and a valid page cursor.', 'INVALID_PAGE');
  }
  const next = items.filter(item => item.id > cursor).sort((first, second) => first.id - second.id).slice(0, size + 1);
  const page = next.slice(0, size);
  return { items: page, next_after: next.length > size ? page.at(-1).id : null };
}

function fieldDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const parsed = new Date(value + 'T00:00:00Z');
  return Number.isFinite(parsed.valueOf()) && parsed.toISOString().slice(0, 10) === value ? parsed : null;
}

route('GET', '/api/v1/me', (u) => {
  requireFieldClinician(u);
  return { id: u.id, name: u.name, role: u.role, clinic_id: getUserClinicId(u) };
});

route('GET', '/api/v1/clients', (u, _b, _p, ctx) => {
  requireFieldClinician(u);
  const items = visibleClients(u)
    .filter(client => String(client.status || 'active') === 'active')
    .map(({ id, name }) => ({ id, name }));
  return fieldPage(ctx.query, items);
});

route('GET', '/api/v1/appointments', (u, _b, _p, ctx) => {
  requireFieldClinician(u);
  const start = fieldDate(ctx.query.start);
  const end = fieldDate(ctx.query.end);
  if (!start || !end || start > end || end - start > 30 * 86400000) {
    bad(400, 'Choose a date range of at most 31 calendar days.', 'INVALID_DATE_RANGE');
  }
  const clients = new Map(visibleClients(u)
    .filter(client => String(client.status || 'active') === 'active')
    .map(({ id, name }) => [id, name]));
  const items = all('SELECT a.id, a.client_id, a.start, a.end, a.status FROM appointments a WHERE a.user_id=?', u.id)
    .filter(appointment => {
      const day = String(appointment.start || '').slice(0, 10);
      return day >= ctx.query.start && day <= ctx.query.end &&
        String(appointment.status || 'scheduled') !== 'cancelled' && clients.has(appointment.client_id);
    })
    .map(({ id, client_id, start, end, status }) => ({
      id, client_id, client_name: clients.get(client_id), start, end, status: status || 'scheduled'
    }));
  return fieldPage(ctx.query, items);
});

// ---------- B2B Commercial Software Licensing, Hybrid Caps & Legal Agreements API ----------
function enrichLicenseRow(lic, activeClientsCount = 0, activeSeatsCount = 0) {
  if (!lic) return null;
  const isPrimary = Number(lic.is_primary) === 1;
  const effClients = isPrimary ? activeClientsCount : Math.min(Number(lic.max_clients) || 15, Math.round((Number(lic.max_clients) || 15) * 0.75));
  const effSeats = isPrimary ? activeSeatsCount : Math.min(Number(lic.max_seats) || 8, Math.round((Number(lic.max_seats) || 8) * 0.8));

  const quote = G.calculateLicenseQuote({
    tier: lic.tier,
    activeClients: effClients,
    activeSeats: effSeats,
    maxClientsOverride: lic.max_clients,
    maxSeatsOverride: lic.max_seats,
    baseFeeOverride: lic.base_fee,
    perClientFeeOverride: lic.per_client_fee,
    perSeatFeeOverride: lic.per_seat_fee,
    billingCycle: lic.billing_cycle
  });
  const keyCheck = verifyLicenseKey(lic.license_key);
  const lockedOut = isLicenseLockedOut(lic);
  const agreements = G.generateLicenseAgreements({
    clinicName: lic.clinic_name,
    contactName: lic.contact_name,
    contactEmail: lic.contact_email,
    tier: lic.tier,
    licenseKey: lic.license_key,
    baseFee: lic.base_fee,
    maxClients: lic.max_clients,
    perClientFee: lic.per_client_fee,
    maxSeats: lic.max_seats,
    perSeatFee: lic.per_seat_fee,
    billingCycle: lic.billing_cycle,
    issuedAt: lic.issued_at,
    expiresAt: lic.expires_at,
    msaSignedBy: lic.msa_signed_by,
    msaSignedAt: lic.msa_signed_at,
    baaSignedBy: lic.baa_signed_by,
    baaSignedAt: lic.baa_signed_at,
    eulaAcceptedBy: lic.eula_accepted_by,
    eulaAcceptedAt: lic.eula_accepted_at
  });
  const allAgreementsSigned = Boolean(lic.msa_signed_by && lic.baa_signed_by && lic.eula_accepted_by);

  return {
    ...lic,
    isPrimary,
    activeClients: effClients,
    activeSeats: effSeats,
    isLockedOut: lockedOut,
    signatureValid: keyCheck.valid,
    keyExpired: keyCheck.expired,
    keyCheck,
    hybridPricing: quote,
    allAgreementsSigned,
    agreements
  };
}

function buildLicensingPayload(u = null) {
  const allClientsList = all('SELECT id,clinic_id FROM clients');
  const allUsersList = all('SELECT id,role,clinic_id FROM users');
  const rawLicenses = all('SELECT * FROM clinic_licenses ORDER BY id DESC');
  const showAll = !u || isPlatformAdmin(u);
  const uClinicId = u ? getUserClinicId(u) : 1;

  const scopedLicenses = showAll
    ? rawLicenses
    : rawLicenses.filter((l) => (Number(l.clinic_id) || 1) === uClinicId);

  const enriched = scopedLicenses.map((l) => {
    const cid = Number(l.clinic_id) || 1;
    const realClients = allClientsList.filter((c) => (Number(c.clinic_id) || 1) === cid).length;
    const realSeats = allUsersList.filter((usr) => (Number(usr.clinic_id) || 1) === cid && ['BCBA', 'RBT', 'ADMIN', 'OWNER'].includes(usr.role)).length;
    const hasRealRows = realClients > 0 || realSeats > 0 || Number(l.is_primary) === 1 || !showAll;
    const row = enrichLicenseRow(l, realClients, realSeats);
    if (hasRealRows && row) {
      row.activeClients = realClients;
      row.activeSeats = realSeats;
    }
    return row;
  });

  const primaryLicense = showAll
    ? (enriched.find((l) => l.isPrimary) || enriched[0] || null)
    : (enriched[0] || null);

  const activeLicenses = enriched.filter((l) => l.status === 'active' && !l.isLockedOut);
  const totalLicensingMrr = activeLicenses.reduce((sum, l) => sum + (l.hybridPricing ? l.hybridPricing.netMonthlyTotal : 0), 0);
  const totalLicensingArr = totalLicensingMrr * 12;

  return {
    primaryLicense,
    clinicLicenses: enriched,
    isPlatformAdmin: showAll,
    dbEngine: DB_ENGINE,
    portfolioSummary: {
      totalLicenses: enriched.length,
      activeCount: activeLicenses.length,
      lockedOutCount: enriched.filter((l) => l.isLockedOut).length,
      pendingAgreementsCount: enriched.filter((l) => !l.allAgreementsSigned).length,
      totalLicensingMrr,
      totalLicensingArr
    },
    tiers: G.LICENSE_TIERS
  };
}

function assertCanAccessLicense(u, licRow) {
  if (!licRow) bad(404, 'Clinic license not found');
  if (isPlatformAdmin(u)) return;
  const uClinic = getUserClinicId(u);
  const lClinic = Number(licRow.clinic_id) || 1;
  if (uClinic !== lClinic) bad(403, 'Access denied: cannot view or modify another clinic\'s license');
}

route('GET', '/api/licensing/status', () => {
  const p = getPrimaryLicense();
  const locked = isLicenseLockedOut(p);
  return {
    clinicName: p ? p.clinic_name : 'Effective Behavioral Approach',
    tier: p ? p.tier : 'growth',
    status: p ? p.status : 'active',
    isLockedOut: locked,
    expiresAt: p ? p.expires_at : null,
    enforcementPolicy: 'hard_lockout',
    dbEngine: DB_ENGINE
  };
}, { public: true });

route('GET', '/api/licensing', (u) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA', 'SUPER_ADMIN');
  return buildLicensingPayload(u);
});

route('GET', '/api/licensing/:id/agreements', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA', 'SUPER_ADMIN');
  const row = get('SELECT * FROM clinic_licenses WHERE id=?', Number(p.id));
  assertCanAccessLicense(u, row);
  const cid = Number(row.clinic_id) || 1;
  const activeClientsCount = all('SELECT id,clinic_id FROM clients').filter((c) => (Number(c.clinic_id) || 1) === cid).length;
  const activeSeatsCount = all('SELECT id,role,clinic_id FROM users').filter((usr) => (Number(usr.clinic_id) || 1) === cid && ['BCBA', 'RBT', 'ADMIN', 'OWNER'].includes(usr.role)).length;
  const enriched = enrichLicenseRow(row, activeClientsCount, activeSeatsCount);
  return {
    licenseId: row.id,
    clinicId: cid,
    clinicName: row.clinic_name,
    licenseKey: row.license_key,
    allAgreementsSigned: enriched.allAgreementsSigned,
    ...enriched.agreements
  };
});

route('POST', '/api/licensing/issue', (u, b) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  if (!isPlatformAdmin(u)) bad(403, 'Only Platform Super-Admin can issue licenses for new clinics.');
  const clinicName = String(b.clinic_name || '').trim();
  const contactName = String(b.contact_name || '').trim();
  const contactEmail = String(b.contact_email || '').trim().toLowerCase();
  if (!clinicName || !contactName || !contactEmail) {
    bad(400, 'Clinic name, contact name, and contact email are required');
  }
  const tierKey = ['starter', 'growth', 'enterprise'].includes(String(b.tier || '').toLowerCase())
    ? String(b.tier).toLowerCase()
    : 'growth';
  const tMeta = G.LICENSE_TIERS[tierKey] || G.LICENSE_TIERS.growth;
  const baseFee = b.base_fee !== undefined ? Math.max(0, Number(b.base_fee)) : tMeta.baseFee;
  const maxClients = b.max_clients !== undefined ? Math.max(1, Number(b.max_clients)) : tMeta.maxClients;
  const perClientFee = b.per_client_fee !== undefined ? Math.max(0, Number(b.per_client_fee)) : tMeta.perClientFee;
  const maxSeats = b.max_seats !== undefined ? Math.max(1, Number(b.max_seats)) : tMeta.maxSeats;
  const perSeatFee = b.per_seat_fee !== undefined ? Math.max(0, Number(b.per_seat_fee)) : tMeta.perSeatFee;
  const billingCycle = String(b.billing_cycle || 'annual').toLowerCase() === 'monthly' ? 'monthly' : 'annual';
  const todayStr = getLocalDate();
  const expiresAt = b.expires_at ? String(b.expires_at).slice(0, 10) : getLocalDate(new Date(Date.now() + 365 * 86400e3));
  const licenseKey = makeLicenseKey({ tier: tierKey, maxClients, maxSeats, expiresAt });
  const signNow = Boolean(b.auto_sign);
  const nowIso = new Date().toISOString();
  const signer = signNow ? `${contactName} (Authorized Signer)` : '';
  const signTs = signNow ? nowIso : '';
  const status = b.status || (signNow ? 'active' : 'pending_agreement');

  // Create dedicated isolated clinic tenant record
  const slug = clinicName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 48) + '-' + crypto.randomBytes(2).toString('hex');
  const clinicRes = run(
    'INSERT INTO clinics(name,slug,owner_email,status,plan_tier,billing_cycle,onboarding_status,baa_status,current_period_end,license_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    clinicName, slug, contactEmail, status, tierKey, billingCycle, status === 'active' ? 'active' : 'pilot', signNow ? 'executed' : 'pending', expiresAt, null, nowIso
  );
  const newClinicId = Number(clinicRes.lastInsertRowid);

  const res = run(
    'INSERT INTO clinic_licenses(clinic_id, clinic_name, contact_name, contact_email, tier, status, license_key, base_fee, max_clients, per_client_fee, max_seats, per_seat_fee, billing_cycle, is_primary, issued_at, expires_at, msa_signed_by, msa_signed_at, baa_signed_by, baa_signed_at, eula_accepted_by, eula_accepted_at, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    newClinicId,
    clinicName,
    contactName,
    contactEmail,
    tierKey,
    status,
    licenseKey,
    baseFee,
    maxClients,
    perClientFee,
    maxSeats,
    perSeatFee,
    billingCycle,
    0,
    todayStr,
    expiresAt,
    signer,
    signTs,
    signer,
    signTs,
    signer,
    signTs,
    String(b.notes || `Issued ${tMeta.name} hybrid license (${maxClients} client cap / ${maxSeats} clinician seat cap).`).trim()
  );

  const newId = Number(res.lastInsertRowid);
  run('UPDATE clinics SET license_id=? WHERE id=?', newId, newClinicId);

  if (b.lead_id) {
    try {
      run('UPDATE leads SET status=? WHERE id=?', 'won', Number(b.lead_id));
    } catch (e) {}
  }

  logAudit(u, { entity_type: 'clinic_license', entity_id: newId, action: 'ISSUE_CLINIC_LICENSE', details: `Issued ${tierKey.toUpperCase()} license key ${licenseKey} to ${clinicName} (clinic #${newClinicId})` });
  return { id: newId, clinic_id: newClinicId, license_key: licenseKey, ...buildLicensingPayload(u) };
});

route('PATCH', '/api/licensing/:id', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const id = Number(p.id);
  const row = get('SELECT * FROM clinic_licenses WHERE id=?', id);
  assertCanAccessLicense(u, row);

  const tierKey = b.tier !== undefined ? String(b.tier).toLowerCase() : row.tier;
  const tMeta = G.LICENSE_TIERS[tierKey] || G.LICENSE_TIERS.growth;
  const status = b.status !== undefined ? String(b.status).trim() : row.status;
  const baseFee = b.base_fee !== undefined ? Math.max(0, Number(b.base_fee)) : (b.tier && b.tier !== row.tier ? tMeta.baseFee : row.base_fee);
  const maxClients = b.max_clients !== undefined ? Math.max(1, Number(b.max_clients)) : (b.tier && b.tier !== row.tier ? tMeta.maxClients : row.max_clients);
  const perClientFee = b.per_client_fee !== undefined ? Math.max(0, Number(b.per_client_fee)) : (b.tier && b.tier !== row.tier ? tMeta.perClientFee : row.per_client_fee);
  const maxSeats = b.max_seats !== undefined ? Math.max(1, Number(b.max_seats)) : (b.tier && b.tier !== row.tier ? tMeta.maxSeats : row.max_seats);
  const perSeatFee = b.per_seat_fee !== undefined ? Math.max(0, Number(b.per_seat_fee)) : (b.tier && b.tier !== row.tier ? tMeta.perSeatFee : row.per_seat_fee);
  const billingCycle = b.billing_cycle !== undefined ? String(b.billing_cycle).toLowerCase() : row.billing_cycle;
  const expiresAt = b.expires_at !== undefined ? String(b.expires_at).slice(0, 10) : row.expires_at;
  const notes = b.notes !== undefined ? String(b.notes).trim() : row.notes;
  const licenseKey = b.license_key !== undefined
    ? String(b.license_key).trim()
    : makeLicenseKey({ tier: tierKey, maxClients, maxSeats, expiresAt });

  run(
    'UPDATE clinic_licenses SET tier=?, status=?, license_key=?, base_fee=?, max_clients=?, per_client_fee=?, max_seats=?, per_seat_fee=?, billing_cycle=?, expires_at=?, notes=? WHERE id=?',
    tierKey,
    status,
    licenseKey,
    baseFee,
    maxClients,
    perClientFee,
    maxSeats,
    perSeatFee,
    billingCycle,
    expiresAt,
    notes,
    id
  );
  if (row.clinic_id) {
    try {
      run('UPDATE clinics SET status=?, plan_tier=?, billing_cycle=?, current_period_end=? WHERE id=?', status, tierKey, billingCycle, expiresAt, Number(row.clinic_id));
    } catch (e) {}
  }
  logAudit(u, { entity_type: 'clinic_license', entity_id: id, action: 'UPDATE_CLINIC_LICENSE', details: `Updated ${row.clinic_name}: status=${status}, tier=${tierKey}, caps=${maxClients}C/${maxSeats}S` });
  return { id, ...buildLicensingPayload(u) };
});

route('POST', '/api/licensing/:id/activate-key', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const id = Number(p.id);
  const row = get('SELECT * FROM clinic_licenses WHERE id=?', id);
  assertCanAccessLicense(u, row);

  let targetKey = String(b.license_key || '').trim();
  let nextExpiresAt = b.expires_at ? String(b.expires_at).slice(0, 10) : getLocalDate(new Date(Date.now() + 365 * 86400e3));
  let nextTier = b.tier ? String(b.tier).toLowerCase() : row.tier;
  let nextMaxClients = b.max_clients !== undefined ? Number(b.max_clients) : row.max_clients;
  let nextMaxSeats = b.max_seats !== undefined ? Number(b.max_seats) : row.max_seats;

  if (!targetKey || b.renew) {
    targetKey = makeLicenseKey({ tier: nextTier, maxClients: nextMaxClients, maxSeats: nextMaxSeats, expiresAt: nextExpiresAt });
  } else {
    const check = verifyLicenseKey(targetKey);
    if (!check.valid) bad(400, check.reason || 'Invalid cryptographic license key');
    if (check.expired) bad(400, 'Provided license key is already expired');
    nextMaxClients = check.maxClients;
    nextMaxSeats = check.maxSeats;
    nextExpiresAt = check.expiresAt;
  }

  run(
    'UPDATE clinic_licenses SET status=?, tier=?, license_key=?, max_clients=?, max_seats=?, expires_at=? WHERE id=?',
    'active',
    nextTier,
    targetKey,
    nextMaxClients,
    nextMaxSeats,
    nextExpiresAt,
    id
  );
  if (row.clinic_id) {
    try {
      run('UPDATE clinics SET status=?, onboarding_status=?, current_period_end=? WHERE id=?', 'active', 'active', nextExpiresAt, Number(row.clinic_id));
    } catch (e) {}
  }
  logAudit(u, { entity_type: 'clinic_license', entity_id: id, action: 'ACTIVATE_LICENSE_KEY', details: `Activated/renewed cryptographic key ${targetKey} for ${row.clinic_name} (expires ${nextExpiresAt})` });
  return { id, license_key: targetKey, status: 'active', expires_at: nextExpiresAt, ...buildLicensingPayload(u) };
});

route('POST', '/api/licensing/:id/sign-agreement', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const id = Number(p.id);
  const row = get('SELECT * FROM clinic_licenses WHERE id=?', id);
  assertCanAccessLicense(u, row);

  const docType = String(b.agreement_type || b.type || 'all').toLowerCase();
  const signer = String(b.signer_name || `${u.name} (${u.role})`).trim();
  if (!signer) bad(400, 'Authorized signer name is required');
  const nowIso = new Date().toISOString();

  const msaBy = (docType === 'msa' || docType === 'all') ? signer : row.msa_signed_by;
  const msaAt = (docType === 'msa' || docType === 'all') ? nowIso : row.msa_signed_at;
  const baaBy = (docType === 'baa' || docType === 'all') ? signer : row.baa_signed_by;
  const baaAt = (docType === 'baa' || docType === 'all') ? nowIso : row.baa_signed_at;
  const eulaBy = (docType === 'eula' || docType === 'all') ? signer : row.eula_accepted_by;
  const eulaAt = (docType === 'eula' || docType === 'all') ? nowIso : row.eula_accepted_at;

  const allSigned = Boolean(msaBy && baaBy && eulaBy);
  const nextStatus = (row.status === 'pending_agreement' && allSigned) ? 'active' : row.status;

  run(
    'UPDATE clinic_licenses SET status=?, msa_signed_by=?, msa_signed_at=?, baa_signed_by=?, baa_signed_at=?, eula_accepted_by=?, eula_accepted_at=? WHERE id=?',
    nextStatus,
    msaBy,
    msaAt,
    baaBy,
    baaAt,
    eulaBy,
    eulaAt,
    id
  );
  if (row.clinic_id && baaBy) {
    try {
      run('UPDATE clinics SET baa_status=?, status=? WHERE id=?', 'executed', nextStatus, Number(row.clinic_id));
    } catch (e) {}
  }
  logAudit(u, { entity_type: 'clinic_license', entity_id: id, action: 'SIGN_LEGAL_AGREEMENT', details: `${signer} electronically signed ${docType.toUpperCase()} for ${row.clinic_name}` });
  return { id, signed: docType, signer, signed_at: nowIso, status: nextStatus, ...buildLicensingPayload(u) };
});

// ---------- HIPAA White-Glove Clinic Onboarding, Governance & Audit Controls (Zero Payment Gateway) ----------
route('POST', '/api/clinics/provision', (u, b, _p, ctx) => {
  needPlatformAdmin(u);
  const clinicName = String(b.clinic_name || '').trim();
  const ownerName = String(b.owner_name || b.contact_name || '').trim();
  const ownerEmail = String(b.owner_email || b.contact_email || '').trim().toLowerCase();
  if (!clinicName || !ownerName || !ownerEmail || !ownerEmail.includes('@')) {
    bad(400, 'Clinic name, owner full name, and valid owner work email are required');
  }
  if (get('SELECT id FROM users WHERE email=?', ownerEmail)) {
    bad(409, 'A user with this owner email already exists.');
  }
  const tierKey = ['starter', 'growth', 'enterprise'].includes(String(b.tier || '').toLowerCase()) ? String(b.tier).toLowerCase() : 'growth';
  const tMeta = G.LICENSE_TIERS[tierKey] || G.LICENSE_TIERS.growth;
  const maxClients = b.max_clients ? Math.max(1, Number(b.max_clients)) : tMeta.maxClients;
  const maxSeats = b.max_seats ? Math.max(1, Number(b.max_seats)) : tMeta.maxSeats;
  const billingCycle = String(b.billing_cycle || 'annual').toLowerCase() === 'monthly' ? 'monthly' : 'annual';
  const onboardingStatus = String(b.onboarding_status || 'pilot').trim();
  const baaExecutedOffline = Boolean(b.baa_executed_offline || b.auto_sign);
  const todayStr = getLocalDate();
  const expiresAt = b.expires_at ? String(b.expires_at).slice(0, 10) : getLocalDate(new Date(Date.now() + 365 * 86400e3));
  const licenseKey = makeLicenseKey({ tier: tierKey, maxClients, maxSeats, expiresAt });
  const nowIso = new Date().toISOString();
  const signer = baaExecutedOffline ? `${ownerName} (Executed Offline BAA/MSA)` : '';
  const signTs = baaExecutedOffline ? nowIso : '';
  const status = baaExecutedOffline ? 'active' : 'pending_agreement';

  const slug = clinicName.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 44) + '-' + crypto.randomBytes(2).toString('hex');
  const cr = run(
    'INSERT INTO clinics(name,slug,owner_email,status,plan_tier,billing_cycle,onboarding_status,baa_status,current_period_end,license_id,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    clinicName, slug, ownerEmail, status, tierKey, billingCycle, onboardingStatus, baaExecutedOffline ? 'executed' : 'pending', expiresAt, null, nowIso
  );
  const clinicId = Number(cr.lastInsertRowid);

  const lr = run(
    'INSERT INTO clinic_licenses(clinic_id, clinic_name, contact_name, contact_email, tier, status, license_key, base_fee, max_clients, per_client_fee, max_seats, per_seat_fee, billing_cycle, is_primary, issued_at, expires_at, msa_signed_by, msa_signed_at, baa_signed_by, baa_signed_at, eula_accepted_by, eula_accepted_at, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    clinicId, clinicName, ownerName, ownerEmail, tierKey, status, licenseKey,
    tMeta.baseFee, maxClients, tMeta.perClientFee, maxSeats, tMeta.perSeatFee, billingCycle, 0,
    todayStr, expiresAt, signer, signTs, signer, signTs, signer, signTs,
    String(b.notes || `White-glove HIPAA ${onboardingStatus} clinic provisioned by ${u.name}.`).trim()
  );
  const licenseId = Number(lr.lastInsertRowid);
  run('UPDATE clinics SET license_id=? WHERE id=?', licenseId, clinicId);

  // Auto-generate a 7-day single-use OWNER onboarding invite link (zero hardcoded passwords, SHA-256 hashed at rest!)
  const inviteToken = 'inv_' + crypto.randomBytes(16).toString('hex');
  const inviteTokenHash = hashInviteToken(inviteToken);
  const invExpiresAt = new Date(Date.now() + 7 * 86400e3).toISOString();
  run(
    'INSERT INTO staff_invites(clinic_id,email,name,role,token,token_hash,invited_by,expires_at,accepted_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    clinicId, ownerEmail, ownerName, 'OWNER', PRODUCTION_MODE ? null : inviteToken, inviteTokenHash, u.name, invExpiresAt, '', nowIso
  );
  const baseUrl = process.env.APP_BASE_URL || (ctx && ctx.origin) || `http://localhost:${PORT}`;
  const ownerInviteUrl = `${baseUrl}/#invite=${encodeURIComponent(inviteToken)}`;

  logAudit(u, {
    clinic_id: clinicId,
    entity_type: 'clinic',
    entity_id: clinicId,
    action: 'PROVISION_PILOT_CLINIC',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Provisioned isolated clinic #${clinicId} (${clinicName}, ${tierKey.toUpperCase()}, ${onboardingStatus}) and issued OWNER invite for ${ownerEmail}`
  });

  return {
    ok: true,
    clinic: get('SELECT * FROM clinics WHERE id=?', clinicId),
    license: get('SELECT * FROM clinic_licenses WHERE id=?', licenseId),
    ownerInviteToken: inviteToken,
    ownerInviteUrl,
    expiresAt: invExpiresAt
  };
});

route('GET', '/api/clinics/overview', (u) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const isVendor = isPlatformAdmin(u);
  const uClinic = getUserClinicId(u);
  const licPayload = buildLicensingPayload(u);
  const allClinics = all('SELECT * FROM clinics ORDER BY id DESC');
  const allUsers = all('SELECT id,name,email,role,clinic_id,mfa_enabled,status,disabled_at FROM users');
  const allSessions = all('SELECT * FROM user_sessions');
  const allInvites = all('SELECT * FROM staff_invites ORDER BY id DESC');
  const allAudit = all('SELECT * FROM audit_logs ORDER BY id DESC');

  const scopedClinics = isVendor ? allClinics : allClinics.filter((c) => Number(c.id) === uClinic);
  const scopedUsers = isVendor ? allUsers : allUsers.filter((usr) => usr.role !== 'SUPER_ADMIN' && (Number(usr.clinic_id) || 1) === uClinic);
  const nowMs = Date.now();
  const activeSessions = allSessions.filter((s) =>
    !s.revoked_at &&
    new Date(s.expires_at).getTime() > nowMs &&
    (isVendor || (Number(s.clinic_id) || 1) === uClinic)
  );
  const scopedInvites = isVendor
    ? allInvites
    : allInvites.filter((i) => (Number(i.clinic_id) || 1) === uClinic);
  const scopedAudit = (isVendor ? allAudit : allAudit.filter((a) => Number(a.clinic_id) === uClinic)).slice(0, 60);

  const staffUsers = scopedUsers.filter((usr) => ['SUPER_ADMIN', 'OWNER', 'ADMIN', 'BCBA', 'RBT'].includes(usr.role));
  const activeStaffUsers = staffUsers.filter((usr) => String(usr.status || 'active') !== 'disabled');
  const mfaEnabledCount = activeStaffUsers.filter((usr) => Number(usr.mfa_enabled) === 1).length;
  const mfaAdoptionPct = activeStaffUsers.length ? Math.round((mfaEnabledCount / activeStaffUsers.length) * 100) : 0;

  return {
    isPlatformAdmin: isVendor,
    productionMode: PRODUCTION_MODE,
    demoMode: DEMO_MODE,
    dbEngine: DB_ENGINE,
    persistentStorage: Boolean(db.isPersistent),
    hipaaSummary: {
      idleTimeoutMinutes: HIPAA_IDLE_TIMEOUT_MIN,
      mfaAdoptionPct,
      mfaEnabledUsers: mfaEnabledCount,
      totalStaffUsers: activeStaffUsers.length,
      activeSessionsCount: activeSessions.length,
      executedBaasCount: scopedClinics.filter((c) => c.baa_status === 'executed').length,
      totalClinicsCount: scopedClinics.length,
      recentPhiAuditEvents: scopedAudit.filter((a) => Number(a.phi_access) === 1).length,
      clientVaultDisabled: !ALLOW_CLIENT_VAULT,
      auditLogImmutable: DB_ENGINE === 'postgres'
    },
    clinics: scopedClinics,
    staffSecurity: staffUsers.map((usr) => ({
      id: usr.id,
      name: usr.name,
      email: usr.email,
      role: usr.role,
      clinic_id: Number(usr.clinic_id) || 0,
      status: String(usr.status || 'active'),
      disabled_at: usr.disabled_at || '',
      mfa_enabled: Boolean(Number(usr.mfa_enabled) === 1),
      active_sessions: activeSessions.filter((s) => Number(s.user_id) === Number(usr.id)).length
    })),
    invites: scopedInvites,
    recentAuditLogs: scopedAudit,
    licensing: licPayload
  };
});

function filterAuditLogRows(u, query = {}) {
  const isVendor = isPlatformAdmin(u);
  const uClinic = getUserClinicId(u);
  let rows = all('SELECT * FROM audit_logs ORDER BY id DESC');
  if (!isVendor) {
    rows = rows.filter((a) => Number(a.clinic_id) === uClinic);
  }
  if (query.phi_only === '1') {
    rows = rows.filter((a) => Number(a.phi_access) === 1);
  }
  if (query.action) {
    const actFilter = String(query.action).trim().toUpperCase();
    rows = rows.filter((a) => String(a.action || '').toUpperCase().includes(actFilter));
  }
  if (query.outcome) {
    const outFilter = String(query.outcome).trim().toUpperCase();
    rows = rows.filter((a) => String(a.outcome || '').toUpperCase() === outFilter);
  }
  if (query.user_id) {
    const uidFilter = Number(query.user_id);
    if (uidFilter) rows = rows.filter((a) => Number(a.user_id) === uidFilter);
  }
  if (query.client_id) {
    const cidFilter = Number(query.client_id);
    if (cidFilter) rows = rows.filter((a) => Number(a.client_id) === cidFilter);
  }
  if (query.from) {
    const fromStr = String(query.from).slice(0, 10);
    rows = rows.filter((a) => String(a.ts || '').slice(0, 10) >= fromStr);
  }
  if (query.to) {
    const toStr = String(query.to).slice(0, 10);
    rows = rows.filter((a) => String(a.ts || '').slice(0, 10) <= toStr);
  }
  return rows;
}

route('GET', '/api/audit-logs', (u, _b, _p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA', 'SUPER_ADMIN');
  const q = (ctx && ctx.query) || {};
  const limit = Math.max(10, Math.min(500, Number(q.limit) || 150));
  const rows = filterAuditLogRows(u, q);
  return {
    total: rows.length,
    immutableEnforced: DB_ENGINE === 'postgres',
    logs: rows.slice(0, limit)
  };
});

route('GET', '/api/audit-logs/export', (u, _b, _p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const q = (ctx && ctx.query) || {};
  const rows = filterAuditLogRows(u, q);
  const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = ['id', 'ts', 'clinic_id', 'user_id', 'user_name', 'user_role', 'client_id', 'session_id', 'entity_type', 'entity_id', 'action', 'outcome', 'phi_access', 'ip_address', 'details'];
  const lines = [
    header.join(','),
    ...rows.map((a) => header.map((col) => csvEsc(a[col])).join(','))
  ];
  logAudit(u, {
    entity_type: 'audit_logs',
    action: 'EXPORT_AUDIT_LOGS',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Exported ${rows.length} HIPAA audit log row(s) as CSV`
  });
  return {
    filename: `EBA_HIPAA_Audit_Logs_${getLocalDate()}.csv`,
    rowCount: rows.length,
    csv: lines.join('\n')
  };
});

route('GET', '/api/clinics/:id/export', (u, _b, p, ctx) => {
  need(u, 'OWNER', 'SUPER_ADMIN');
  const targetClinicId = Number(p.id);
  if (!targetClinicId) bad(400, 'Valid clinic ID required');
  if (!isPlatformAdmin(u) && targetClinicId !== getUserClinicId(u)) {
    bad(403, 'Cannot export records for another clinic.');
  }
  const clinic = get('SELECT * FROM clinics WHERE id=?', targetClinicId);
  if (!clinic) bad(404, 'Clinic not found');
  const clinicClients = all('SELECT * FROM clients').filter((c) => (Number(c.clinic_id) || 1) === targetClinicId);
  const clientIds = new Set(clinicClients.map((c) => Number(c.id)));
  const byClient = (tbl) => {
    try { return all(`SELECT * FROM ${tbl}`).filter((r) => clientIds.has(Number(r.client_id))); } catch (e) { return []; }
  };
  const clinicSessions = byClient('sessions');
  const sessionIds = new Set(clinicSessions.map((s) => Number(s.id)));
  const clinicGoals = byClient('goals');
  const goalIds = new Set(clinicGoals.map((g) => Number(g.id)));
  const clinicTrials = all('SELECT * FROM trials').filter((t) => sessionIds.has(Number(t.session_id)) || goalIds.has(Number(t.goal_id)));
  const clinicUsers = all('SELECT id,name,email,role,clinic_id,status,disabled_at,mfa_enabled,created_at,password_updated_at FROM users')
    .filter((usr) => usr.role !== 'SUPER_ADMIN' && (Number(usr.clinic_id) || 1) === targetClinicId)
    .map((usr) => ({
      id: usr.id,
      name: usr.name,
      email: usr.email,
      role: usr.role,
      clinic_id: Number(usr.clinic_id) || 1,
      status: String(usr.status || 'active'),
      disabled_at: usr.disabled_at || '',
      mfa_enabled: Boolean(Number(usr.mfa_enabled) === 1),
      created_at: usr.created_at || '',
      password_updated_at: usr.password_updated_at || ''
    }));
  const clinicAudit = all('SELECT * FROM audit_logs ORDER BY id DESC').filter((a) => Number(a.clinic_id) === targetClinicId);

  const tables = {
    users: clinicUsers,
    clients: clinicClients,
    assignments: byClient('assignments'),
    goals: clinicGoals,
    plans: byClient('plans'),
    stories: byClient('stories'),
    appointments: byClient('appointments'),
    sessions: clinicSessions,
    trials: clinicTrials,
    authorizations: byClient('authorizations'),
    abc_logs: byClient('abc_logs'),
    supervision_logs: byClient('supervision_logs'),
    behavior_programs: byClient('behavior_programs'),
    behavior_events: byClient('behavior_events'),
    session_events: byClient('session_events'),
    task_analyses: byClient('task_analyses'),
    fidelity_ioa_logs: byClient('fidelity_ioa_logs'),
    client_assessments: byClient('client_assessments'),
    assessment_findings: byClient('assessment_findings'),
    smart_goal_drafts: byClient('smart_goal_drafts'),
    reauth_reports: byClient('reauth_reports'),
    audit_logs: clinicAudit
  };
  const recordCounts = {};
  Object.entries(tables).forEach(([k, arr]) => { recordCounts[k] = arr.length; });
  logAudit(u, {
    clinic_id: targetClinicId,
    entity_type: 'clinic',
    entity_id: targetClinicId,
    action: 'CLINIC_DATA_EXPORT',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Exported portable clinic backup for #${targetClinicId} (${clinicClients.length} client(s), ${clinicSessions.length} session(s))`
  });
  return {
    exportedAt: new Date().toISOString(),
    clinicId: targetClinicId,
    clinicName: clinic.name,
    recordCounts,
    tables
  };
});

route('POST', '/api/staff/:id/revoke-sessions', (u, _b, p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id FROM users WHERE id=?', targetId);
  assertCanAdminStaffMember(u, targetUser);
  const nowIso = new Date().toISOString();
  const active = all('SELECT jti,revoked_at FROM user_sessions WHERE user_id=?', targetId).filter((s) => !s.revoked_at);
  run('UPDATE user_sessions SET revoked_at=? WHERE user_id=?', nowIso, targetId);
  logAudit(u, {
    clinic_id: Number(targetUser.clinic_id) || 1,
    entity_type: 'user_sessions',
    entity_id: targetId,
    action: 'REVOKE_STAFF_SESSIONS',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Revoked ${active.length} active session(s) for ${targetUser.name} (${targetUser.email})`
  });
  return { ok: true, userId: targetId, revokedCount: active.length };
});

route('POST', '/api/staff/:id/deactivate', (u, _b, p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const targetId = Number(p.id);
  if (targetId === Number(u.id)) bad(400, 'You cannot deactivate your own account.');
  const targetUser = get('SELECT id,name,email,role,clinic_id,status FROM users WHERE id=?', targetId);
  assertCanAdminStaffMember(u, targetUser);
  const nowIso = new Date().toISOString();
  const active = all('SELECT jti,revoked_at FROM user_sessions WHERE user_id=?', targetId).filter((s) => !s.revoked_at);
  run('UPDATE users SET status=?, disabled_at=? WHERE id=?', 'disabled', nowIso, targetId);
  run('UPDATE user_sessions SET revoked_at=? WHERE user_id=?', nowIso, targetId);
  logAudit(u, {
    clinic_id: Number(targetUser.clinic_id) || 1,
    entity_type: 'user',
    entity_id: targetId,
    action: 'DEACTIVATE_STAFF',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Deactivated ${targetUser.name} (${targetUser.email}) and revoked ${active.length} active session(s)`
  });
  return { ok: true, userId: targetId, status: 'disabled', revokedCount: active.length };
});

route('POST', '/api/staff/:id/reactivate', (u, _b, p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id,status FROM users WHERE id=?', targetId);
  assertCanAdminStaffMember(u, targetUser);
  run('UPDATE users SET status=?, disabled_at=? WHERE id=?', 'active', '', targetId);
  logAudit(u, {
    clinic_id: Number(targetUser.clinic_id) || 1,
    entity_type: 'user',
    entity_id: targetId,
    action: 'REACTIVATE_STAFF',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Reactivated ${targetUser.name} (${targetUser.email})`
  });
  return { ok: true, userId: targetId, status: 'active' };
});

route('POST', '/api/staff/:id/reset-mfa', (u, _b, p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id FROM users WHERE id=?', targetId);
  assertCanAdminStaffMember(u, targetUser);
  const nowIso = new Date().toISOString();
  run('UPDATE users SET mfa_enabled=0, mfa_secret=?, mfa_recovery_hashes=?, mfa_last_step=0 WHERE id=?', '', '[]', targetId);
  run('UPDATE user_sessions SET revoked_at=? WHERE user_id=?', nowIso, targetId);
  logAudit(u, {
    clinic_id: Number(targetUser.clinic_id) || 1,
    entity_type: 'user_mfa',
    entity_id: targetId,
    action: 'ADMIN_RESET_MFA',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Reset 2FA/MFA and revoked active sessions for ${targetUser.name} (${targetUser.email}); user must re-enroll on next sign-in`
  });
  return { ok: true, userId: targetId, mfa_enabled: false };
});

route('POST', '/api/staff/:id/password-reset-link', (u, _b, p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id,status FROM users WHERE id=?', targetId);
  assertCanAdminStaffMember(u, targetUser);
  if (String(targetUser.status || 'active') === 'disabled') {
    bad(400, 'Cannot issue a password reset link for a deactivated account. Reactivate first.');
  }
  const rawToken = 'rst_' + crypto.randomBytes(24).toString('hex');
  const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 30 * 60000).toISOString();
  const clinicId = Number(targetUser.clinic_id) || 1;
  run(
    'INSERT INTO password_reset_tokens(token_hash,user_id,clinic_id,issued_by,created_at,expires_at,used_at) VALUES(?,?,?,?,?,?,?)',
    tokenHash, targetId, clinicId, u.name, nowIso, expiresAt, ''
  );
  const baseUrl = process.env.APP_BASE_URL || (ctx && ctx.origin) || `http://localhost:${PORT}`;
  const resetUrl = `${baseUrl}/#reset=${encodeURIComponent(rawToken)}`;
  logAudit(u, {
    clinic_id: clinicId,
    entity_type: 'auth',
    entity_id: targetId,
    action: 'ISSUE_PASSWORD_RESET_LINK',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Issued 30-minute single-use password reset link for ${targetUser.name} (${targetUser.email})`
  });
  return { ok: true, userId: targetId, token: rawToken, resetUrl, expiresAt };
});

// ---------- Invite-Only Clinic Team Onboarding API ----------
route('GET', '/api/invites', (u) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA', 'SUPER_ADMIN');
  const uClinic = getUserClinicId(u);
  const list = all('SELECT * FROM staff_invites ORDER BY id DESC');
  return isPlatformAdmin(u) && u.role === 'SUPER_ADMIN'
    ? list
    : list.filter((inv) => (Number(inv.clinic_id) || 1) === uClinic);
});

route('POST', '/api/invites', (u, b, _p, ctx) => {
  need(u, 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const email = String(b.email || '').trim().toLowerCase();
  const name = String(b.name || '').trim();
  const allowedRoles = isPlatformAdmin(u) ? ['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER', 'PARENT'] : ['BCBA', 'RBT', 'ADMIN', 'BILLER', 'PARENT'];
  const requested = String(b.role || '').toUpperCase();
  const role = allowedRoles.includes(requested) ? requested : 'RBT';
  if (!email || !email.includes('@')) bad(400, 'Valid staff email is required');
  if (!name) bad(400, 'Full name is required');
  if (get('SELECT id FROM users WHERE email=?', email)) bad(409, 'A user with this email already exists.');

  const targetClinicId = (b.clinic_id && isPlatformAdmin(u)) ? Number(b.clinic_id) : getUserClinicId(u);
  const lic = getClinicLicense(targetClinicId);
  if (lic && ['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER'].includes(role)) {
    const activeSeats = all('SELECT id,role,clinic_id,status FROM users').filter((usr) =>
      (Number(usr.clinic_id) || 1) === targetClinicId && String(usr.status || 'active') !== 'disabled' && ['BCBA', 'RBT', 'ADMIN', 'OWNER', 'BILLER'].includes(usr.role)
    ).length;
    if (activeSeats >= Number(lic.max_seats)) {
      bad(403, `License Clinician Seat Cap Reached (${lic.max_seats} staff seats max). Upgrade seats before inviting additional clinicians.`);
    }
  }

  const token = 'inv_' + crypto.randomBytes(16).toString('hex');
  const tokenHash = hashInviteToken(token);
  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 7 * 86400e3).toISOString();
  const res = run(
    'INSERT INTO staff_invites(clinic_id,email,name,role,token,token_hash,invited_by,expires_at,accepted_at,created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    targetClinicId, email, name, role, PRODUCTION_MODE ? null : token, tokenHash, u.name, expiresAt, '', nowIso
  );
  const baseUrl = process.env.APP_BASE_URL || (ctx && ctx.origin) || `http://localhost:${PORT}`;
  const inviteUrl = `${baseUrl}/#invite=${encodeURIComponent(token)}`;
  logAudit(u, { clinic_id: targetClinicId, entity_type: 'staff_invite', entity_id: Number(res.lastInsertRowid), action: 'CREATE_STAFF_INVITE', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `Invited ${name} (${email}) as ${role} for clinic #${targetClinicId}` });
  return {
    ok: true,
    id: Number(res.lastInsertRowid),
    clinic_id: targetClinicId,
    email,
    name,
    role,
    token,
    inviteUrl,
    expiresAt
  };
});

function inspectStaffInvite(rawToken) {
  const token = String(rawToken || '').trim();
  const inv = findInviteByToken(token);
  if (!inv) bad(404, 'Invitation link not found or invalid.');
  if (inv.accepted_at) bad(409, 'This invitation has already been accepted.');
  if (inv.expires_at && new Date(inv.expires_at).getTime() < Date.now()) bad(410, 'This invitation link has expired.');
  const clinic = get('SELECT id,name FROM clinics WHERE id=?', Number(inv.clinic_id) || 1);
  return {
    ok: true,
    email: inv.email,
    name: inv.name,
    role: inv.role,
    clinicId: Number(inv.clinic_id) || 1,
    clinicName: clinic ? clinic.name : 'Effective Behavioral Approach',
    invitedBy: inv.invited_by,
    expiresAt: inv.expires_at,
    strongPasswordRequired: PRODUCTION_MODE
  };
}

async function acceptStaffInvite(rawToken, b, ctx) {
  const token = String(rawToken || '').trim();
  const inv = findInviteByToken(token);
  if (!inv) bad(404, 'Invitation link not found or invalid.');
  if (inv.accepted_at) bad(409, 'This invitation has already been accepted.');
  if (inv.expires_at && new Date(inv.expires_at).getTime() < Date.now()) bad(410, 'This invitation link has expired.');

  const password = String((b && b.password) || '');
  const name = String((b && b.name) || inv.name || '').trim();
  if (!name) bad(400, 'Full name is required');
  const pwCheck = MFA.validatePasswordStrength(password, PRODUCTION_MODE);
  if (!pwCheck.ok) bad(400, pwCheck.error);

  const email = String(inv.email).toLowerCase();
  if (get('SELECT id FROM users WHERE email=?', email)) bad(409, 'An account with this email already exists.');

  const clinicId = Number(inv.clinic_id) || 1;
  const role = ['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER', 'PARENT'].includes(String(inv.role || '').toUpperCase()) ? String(inv.role).toUpperCase() : 'RBT';
  if (['OWNER', 'BCBA', 'RBT', 'ADMIN', 'BILLER'].includes(role)) {
    const cLic = getClinicLicense(clinicId);
    if (cLic) {
      const clinicSeats = all('SELECT id,role,clinic_id,status FROM users').filter((usr) =>
        (Number(usr.clinic_id) || 1) === clinicId && String(usr.status || 'active') !== 'disabled' && ['BCBA', 'RBT', 'ADMIN', 'OWNER', 'BILLER'].includes(usr.role)
      ).length;
      if (clinicSeats >= Number(cLic.max_seats)) {
        bad(403, `Clinic seat cap reached (${cLic.max_seats} max seats). Practice Owner must upgrade seats before adding staff.`);
      }
    }
  }
  const nowIso = new Date().toISOString();
  const fbUid = FB.generateFirebaseUid(email);

  const ur = run(
    'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id,password_updated_at) VALUES(?,?,?,?,?,?,?,?)',
    name, email, hash(password), role, fbUid, nowIso, clinicId, nowIso
  );
  const uid = Number(ur.lastInsertRowid);
  run('UPDATE staff_invites SET accepted_at=? WHERE id=?', nowIso, inv.id);

  // HIPAA Minimum Necessary: Only auto-assign existing clinic clients in demo/sandbox mode.
  // In production, new RBTs start with an empty caseload until explicitly assigned by a BCBA/Owner.
  if (role === 'RBT' && !PRODUCTION_MODE) {
    const clinicClients = all('SELECT id,clinic_id FROM clients').filter((c) => (Number(c.clinic_id) || 1) === clinicId);
    clinicClients.forEach((c) => {
      if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', c.id, uid)) {
        run('INSERT INTO assignments VALUES(?,?)', c.id, uid);
      }
    });
  }

  logAudit({ id: uid, name, role, clinic_id: clinicId }, { clinic_id: clinicId, entity_type: 'user', entity_id: uid, action: 'ACCEPT_STAFF_INVITE', ip_address: ctx && ctx.ip, user_agent: ctx && ctx.userAgent, details: `${email} accepted invite to clinic #${clinicId} as ${role}` });
  if (requiresStaffMfa({ role })) return startMfaEnrollment({ id: uid, email, role }, ctx);
  const tok = makeToken(uid, ctx);
  ctx.setCookie = buildAuthCookies(tok, null, ctx);
  const clinicRec = get('SELECT id,name,baa_status FROM clinics WHERE id=?', clinicId);
  return {
    ok: true,
    id: uid,
    name,
    email,
    role,
    clinic_id: clinicId,
    clinic_name: clinicRec ? clinicRec.name : 'Effective Behavioral Approach',
    baa_status: clinicRec ? clinicRec.baa_status : 'executed',
    mfa_enabled: false,
    mfa_enrollment_required: false
  };
}

route('POST', '/api/invites/inspect', (_u, b) => {
  return inspectStaffInvite(b && b.token);
}, { public: true });

route('POST', '/api/invites/accept', async (_u, b, _p, ctx) => {
  return acceptStaffInvite(b && b.token, b, ctx);
}, { public: true });

route('GET', '/api/invites/:token', (_u, _b, p) => {
  if (PRODUCTION_MODE) bad(410, 'URL-path invite tokens are disabled in HIPAA production mode. Use POST /api/invites/inspect.');
  return inspectStaffInvite(p.token);
}, { public: true });

route('POST', '/api/invites/:token/accept', async (_u, b, p, ctx) => {
  if (PRODUCTION_MODE) bad(410, 'URL-path invite tokens are disabled in HIPAA production mode. Use POST /api/invites/accept.');
  return acceptStaffInvite(p.token, b, ctx);
}, { public: true });

route('POST', '/api/leads', (u, b, _p, ctx) => {
  const name = String(b.name || '').trim().slice(0, 120);
  const email = String(b.email || '').trim().toLowerCase().slice(0, 160);
  const clinicName = String(b.clinic_name || b.clinic || '').trim().slice(0, 160);
  const phone = String(b.phone || '').trim().slice(0, 40);
  const caseload = String(b.caseload_size || b.caseload || '1-10').trim().slice(0, 40);
  const currentSoftware = String(b.current_software || b.software || 'MeasurePM').trim().slice(0, 80);
  const message = String(b.message || '').trim().slice(0, 2000);
  checkRateLimit(`leads_ip:${(ctx && ctx.ip) || 'anon'}`, 10, 60000);
  checkRateLimit(`leads:${email || 'anon'}`, 6, 60000);

  if (!name) bad(400, 'Full name is required');
  if (!email || !email.includes('@')) bad(400, 'Valid work email is required');
  if (!clinicName) bad(400, 'Clinic or practice name is required');

  const now = new Date().toISOString();
  const res = run(
    'INSERT INTO leads(name, email, phone, clinic_name, caseload_size, current_software, message, status, notes, created_at) VALUES(?,?,?,?,?,?,?,?,?,?)',
    name, email, phone, clinicName, caseload, currentSoftware, message, 'new', '', now
  );

  return {
    ok: true,
    id: res.lastInsertRowid || 1,
    message: 'Thank you! A clinical practice specialist from Effective Behavioral Approach will contact you within 24 hours to schedule your live walkthrough.'
  };
}, { public: true });

route('GET', '/api/leads', (u) => {
  // Paying tenant clinics (clinic_id > 1) are strictly blocked from viewing the platform vendor's sales CRM
  if (!isPlatformAdmin(u) && (PRODUCTION_MODE || getUserClinicId(u) !== 1 || !['OWNER', 'ADMIN', 'BCBA'].includes(u.role))) {
    bad(403, 'Platform Super-Admin access required to view vendor CRM leads');
  }
  return all('SELECT * FROM leads ORDER BY id DESC');
});

route('PATCH', '/api/leads/:id', (u, b, p) => {
  if (!isPlatformAdmin(u) && (PRODUCTION_MODE || getUserClinicId(u) !== 1 || !['OWNER', 'ADMIN', 'BCBA'].includes(u.role))) {
    bad(403, 'Platform Super-Admin access required to manage vendor CRM leads');
  }
  const id = Number(p.id);
  const row = get('SELECT * FROM leads WHERE id=?', id);
  if (!row) bad(404, 'Lead not found');
  const status = b.status !== undefined ? String(b.status).trim() : row.status;
  const notes = b.notes !== undefined ? String(b.notes).trim() : row.notes;
  run('UPDATE leads SET status=?, notes=? WHERE id=?', status, notes, id);
  logAudit(u, { entity_type: 'leads', entity_id: id, action: 'UPDATE_LEAD', details: `Status: ${status}` });
  return get('SELECT * FROM leads WHERE id=?', id);
});

function buildFacilityPayload() {
  const rawModels = all('SELECT * FROM facility_models');
  const models = rawModels.map((m) => {
    const config = parse(m.config_json) || (G.DEFAULT_FACILITY_MODELS[0] && G.DEFAULT_FACILITY_MODELS[0].config) || {};
    return {
      id: m.id,
      name: m.name,
      subtitle: m.subtitle,
      is_default: m.is_default,
      updated_at: m.updated_at,
      config,
      proForma: G.calculateFacilityModel(config)
    };
  });

  const rawSignups = all('SELECT * FROM facility_signups');
  const signups = rawSignups.map((s) => {
    const wkHrs = Number(s.weekly_hours) || 20;
    const isGroupOnly = String(s.tier || '').toLowerCase().includes('group');
    const directHrsMo = (isGroupOnly ? 0 : Math.max(0, wkHrs - 2)) * 4.333;
    const groupHrsMo = (isGroupOnly ? wkHrs : 2) * 4.333;
    const supHrsMo = directHrsMo * 0.12;
    const estMonthlyGrossRev = Math.round(
      directHrsMo * 68 + groupHrsMo * 42 + supHrsMo * 125 + 2 * 110 + 1.33 * 140
    );
    return {
      ...s,
      weekly_hours: wkHrs,
      target_month: Number(s.target_month) || 1,
      estMonthlyGrossRev
    };
  });

  const totalSignups = signups.length;
  const committedMonth1 = signups.filter((s) => s.enrollment_status === 'committed' && s.target_month <= 1);
  const waitlistOrPending = signups.filter((s) => s.enrollment_status !== 'committed' || s.target_month > 1);

  const compCount = signups.filter((s) => String(s.tier || '').toLowerCase().includes('comp')).length;
  const focCount = signups.filter((s) => String(s.tier || '').toLowerCase().includes('focus')).length;
  const grpCount = Math.max(0, totalSignups - compCount - focCount);

  const compSharePct = totalSignups ? Math.round((compCount / totalSignups) * 100) : 45;
  const focSharePct = totalSignups ? Math.round((focCount / totalSignups) * 100) : 40;
  const grpSharePct = Math.max(0, 100 - compSharePct - focSharePct);

  const avgWeeklyHoursPerSignup = totalSignups
    ? +(signups.reduce((a, b) => a + b.weekly_hours, 0) / totalSignups).toFixed(1)
    : 24.0;
  const totalCommittedWeeklyHours = committedMonth1.reduce((a, b) => a + b.weekly_hours, 0);
  const projectedMonthlyGrossFromSignups = signups.reduce((a, b) => a + b.estMonthlyGrossRev, 0);

  const activeDbClientsCount = (all('SELECT COUNT(*) c FROM clients')[0] || {}).c || 0;
  const totalLeadsCount = (all('SELECT COUNT(*) c FROM leads')[0] || {}).c || 0;

  return {
    models,
    signups,
    signupSummary: {
      totalSignups,
      committedMonth1Count: committedMonth1.length,
      waitlistCount: waitlistOrPending.length,
      totalCommittedWeeklyHours,
      avgWeeklyHoursPerSignup,
      tierCounts: { Comprehensive: compCount, Focused: focCount, 'Gym Group': grpCount },
      tierSharesPct: {
        compTierSharePct: compSharePct,
        focusedTierSharePct: focSharePct,
        groupGymTierSharePct: grpSharePct
      },
      projectedMonthlyGrossFromSignups
    },
    livePracticeTelemetry: {
      activeDbClientsCount,
      totalLeadsCount
    },
    competitiveMoat: G.SAN_RAMON_COMPETITIVE_MOAT
  };
}

route('GET', '/api/facility-model', (u) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA');
  if (!isPlatformAdmin(u) && getUserClinicId(u) !== 1) bad(403, 'Not allowed');
  return buildFacilityPayload();
});

route('POST', '/api/facility-model', (u, b) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA');
  if (!isPlatformAdmin(u) && getUserClinicId(u) !== 1) bad(403, 'Not allowed');
  const name = String(b.name || '').trim() || 'Custom Clinic & Sensory Gym Scenario';
  const subtitle = String(b.subtitle || '').trim() || 'Custom CapEx, Staffing & Enrollment Pro Forma';
  const cfg = typeof b.config === 'object' && b.config ? b.config : (G.DEFAULT_FACILITY_MODELS[0] && G.DEFAULT_FACILITY_MODELS[0].config) || {};
  const nowStr = new Date().toISOString();
  const res = run(
    'INSERT INTO facility_models(name, subtitle, is_default, config_json, updated_at) VALUES(?,?,?,?,?)',
    name,
    subtitle,
    0,
    JSON.stringify(cfg),
    nowStr
  );
  const newId = Number(res.lastInsertRowid);
  logAudit(u, { entity_type: 'facility_model', entity_id: newId, action: 'CREATE_FACILITY_MODEL', details: `Created scenario: ${name}` });
  return { id: newId, ...buildFacilityPayload() };
});

route('PUT', '/api/facility-model/:id', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA');
  if (!isPlatformAdmin(u) && getUserClinicId(u) !== 1) bad(403, 'Not allowed');
  const id = Number(p.id);
  const row = get('SELECT * FROM facility_models WHERE id=?', id);
  if (!row) bad(404, 'Scenario not found');
  const existingCfg = parse(row.config_json) || {};
  const nextCfg = typeof b.config === 'object' && b.config ? { ...existingCfg, ...b.config } : existingCfg;
  const name = b.name !== undefined ? String(b.name).trim() : row.name;
  const subtitle = b.subtitle !== undefined ? String(b.subtitle).trim() : row.subtitle;
  const nowStr = new Date().toISOString();
  run(
    'UPDATE facility_models SET name=?, subtitle=?, config_json=?, updated_at=? WHERE id=?',
    name,
    subtitle,
    JSON.stringify(nextCfg),
    nowStr,
    id
  );
  logAudit(u, { entity_type: 'facility_model', entity_id: id, action: 'UPDATE_FACILITY_MODEL', details: `Updated scenario: ${name}` });
  return { id, ...buildFacilityPayload() };
});

route('POST', '/api/facility-signups', (u, b) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA');
  if (!isPlatformAdmin(u) && getUserClinicId(u) !== 1) bad(403, 'Not allowed');
  const childName = String(b.child_name || '').trim();
  if (!childName) bad(400, 'Child name or identifier is required');
  const age = Math.max(1, Math.min(21, Number(b.age) || 6));
  const diagnosis = String(b.diagnosis || 'ASD (F84.0)').trim();
  const tier = String(b.tier || 'Comprehensive').trim();
  const weeklyHours = Math.max(2, Math.min(45, Number(b.weekly_hours) || 25));
  const payer = String(b.payer || 'Sample Commercial PPO').trim();
  const cohort = String(b.cohort || 'Morning Cohort (8:30 AM–12:30 PM)').trim();
  const gymTrack = String(b.gym_track || 'Sensory Gym NET & Vestibular Circuit').trim();
  const status = String(b.enrollment_status || 'committed').trim();
  const targetMonth = Math.max(1, Math.min(36, Number(b.target_month) || 1));
  const notes = String(b.notes || '').trim();

  const res = run(
    'INSERT INTO facility_signups(child_name, age, diagnosis, tier, weekly_hours, payer, cohort, gym_track, enrollment_status, target_month, notes) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    childName, age, diagnosis, tier, weeklyHours, payer, cohort, gymTrack, status, targetMonth, notes
  );
  const newId = Number(res.lastInsertRowid);
  logAudit(u, { entity_type: 'facility_signup', entity_id: newId, action: 'ADD_FACILITY_SIGNUP', details: `Added therapy signup: ${childName} (${tier}, ${weeklyHours}h/wk)` });
  return { id: newId, ...buildFacilityPayload() };
});

route('PATCH', '/api/facility-signups/:id', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA');
  if (!isPlatformAdmin(u) && getUserClinicId(u) !== 1) bad(403, 'Not allowed');
  const id = Number(p.id);
  const row = get('SELECT * FROM facility_signups WHERE id=?', id);
  if (!row) bad(404, 'Signup record not found');
  const status = b.enrollment_status !== undefined ? String(b.enrollment_status).trim() : row.enrollment_status;
  const targetMonth = b.target_month !== undefined ? Math.max(1, Math.min(36, Number(b.target_month) || 1)) : row.target_month;
  const weeklyHours = b.weekly_hours !== undefined ? Math.max(2, Math.min(45, Number(b.weekly_hours) || 20)) : row.weekly_hours;
  const tier = b.tier !== undefined ? String(b.tier).trim() : row.tier;
  run('UPDATE facility_signups SET enrollment_status=?, target_month=?, weekly_hours=?, tier=? WHERE id=?', status, targetMonth, weeklyHours, tier, id);
  return { id, ...buildFacilityPayload() };
});

const CPT_BILLING_RATES = {
  '97153': { rate: 16.25, hrRate: 65, label: 'Adaptive Behavior Treatment (1:1 Direct RBT)' },
  '97155': { rate: 31.25, hrRate: 125, label: 'Protocol Modification & Direction (BCBA)' },
  '97156': { rate: 27.50, hrRate: 110, label: 'Family Adaptive Guidance (BCBA)' },
  '97151': { rate: 35.00, hrRate: 140, label: 'Behavior Identification Assessment (BCBA)' }
};

function buildClientBillingSnapshot(c, allUsersList, allAuthsList, allSessionsList, allAssignmentsList) {
  const users = allUsersList || all('SELECT * FROM users');
  const userMap = Object.fromEntries(users.map(u => [u.id, u]));
  const clientAuths = (allAuthsList || all('SELECT * FROM authorizations WHERE client_id=?', c.id))
    .filter(a => Number(a.client_id) === Number(c.id));
  const rawSessions = (allSessionsList || all('SELECT * FROM sessions WHERE client_id=?', c.id))
    .filter(s => Number(s.client_id) === Number(c.id) && s.end !== null);
  const assignments = (allAssignmentsList || all('SELECT a.client_id, a.user_id, u.name user_name, u.role user_role FROM assignments a JOIN users u ON u.id=a.user_id WHERE a.client_id=?', c.id))
    .filter(a => Number(a.client_id) === Number(c.id));

  // Parse payer & authorization info from real RCM tables first; never fabricate synthetic IDs/copays in production
  const useDemoFallbacks = DEMO_MODE && !PRODUCTION_MODE;
  const cClinicId = Number(c.clinic_id) || 1;
  const rcmIns = all('SELECT * FROM rcm_patient_insurance')
    .filter((pi) => Number(pi.clinic_id) === cClinicId && Number(pi.client_id) === Number(c.id) && String(pi.status || 'active') === 'active')
    .sort((a, b) => (Number(a.cob_order) || 1) - (Number(b.cob_order) || 1))[0] || null;
  const rcmPayer = rcmIns ? all('SELECT * FROM rcm_payers').find((py) => Number(py.id) === Number(rcmIns.payer_id) && Number(py.clinic_id) === cClinicId) : null;
  const rcmPlan = (rcmIns && rcmIns.plan_id) ? all('SELECT * FROM rcm_payer_plans').find((pl) => Number(pl.id) === Number(rcmIns.plan_id) && Number(pl.clinic_id) === cClinicId) : null;
  const rcmAuth = all('SELECT * FROM rcm_authorizations')
    .filter((au) => Number(au.clinic_id) === cClinicId && Number(au.client_id) === Number(c.id) && String(au.status || 'active') === 'active')[0] || null;

  const rawIns = String(c.insurance || (useDemoFallbacks ? 'BlueCross ABA Auth #BC-88412' : ''));
  const authMatch = rawIns.match(/#[A-Za-z0-9-]+/);
  const authNumber = rcmAuth && rcmAuth.auth_number
    ? String(rcmAuth.auth_number)
    : (authMatch ? authMatch[0] : (useDemoFallbacks ? `#AUTH-${10000 + Number(c.id) * 412}` : 'Not on file'));
  const payerPrefix = rawIns ? rawIns.split(/Auth|#/i)[0].trim() : '';
  const isBlueCross = /bluecross|bcbs/i.test(payerPrefix);
  const isAetna = /aetna/i.test(payerPrefix);
  const payerName = rcmPayer
    ? String(rcmPayer.name)
    : isBlueCross
      ? 'BlueCross BlueShield Behavioral Health'
      : isAetna
        ? 'Aetna Pediatric Behavioral Health'
        : (payerPrefix || (useDemoFallbacks ? 'Commercial Behavioral Health' : 'Not on file'));
  const memberId = rcmIns && rcmIns.member_id_last4
    ? `••••${rcmIns.member_id_last4}`
    : (useDemoFallbacks
      ? (isBlueCross
        ? `BCBS-9048${10 + Number(c.id)}-01`
        : isAetna
          ? `AET-7731${80 + Number(c.id)}-02`
          : `MBR-6620${30 + Number(c.id)}-01`)
      : 'Not on file');
  const planType = rcmPlan
    ? String(rcmPlan.name)
    : (useDemoFallbacks ? (isBlueCross ? 'Commercial PPO · In-Network' : 'Commercial POS · In-Network') : 'Not on file');
  const copayAmount = useDemoFallbacks ? (Number(c.id) % 2 === 1 ? 25 : 0) : 0;
  const copayInfo = useDemoFallbacks
    ? (copayAmount > 0 ? `$${copayAmount}/visit copay · Annual Deductible Met` : `$0 copay · 100% Covered (Out-of-Pocket Max Met)`)
    : 'Verify via eligibility check';

  // Assigned clinicians (BCBA + assigned RBTs)
  const bcbaUser = users.find(u => u.role === 'BCBA');
  const rbtNames = assignments.map(a => a.user_name || (userMap[a.user_id] || {}).name).filter(Boolean);
  const assignedClinicians = [
    ...(bcbaUser ? [{ id: bcbaUser.id, name: bcbaUser.name, role: 'BCBA' }] : []),
    ...assignments.map(a => {
      const usr = userMap[a.user_id] || {};
      return { id: a.user_id, name: a.user_name || usr.name || 'RBT', role: usr.role || 'RBT' };
    })
  ];
  const assignedTeam = [
    ...(rbtNames.length ? rbtNames : ['Unassigned']),
    ...(bcbaUser ? [bcbaUser.name] : [])
  ].join(' · ');

  // CPT Authorization breakdown
  let totalAuthorizedUnits = 0;
  let totalUsedUnits = 0;
  let authUsedDollarValue = 0;
  let totalAuthorizedDollarValue = 0;

  const authorizations = clientAuths.map(a => {
    const rateObj = CPT_BILLING_RATES[a.code] || CPT_BILLING_RATES['97153'];
    const authU = Number(a.authorized) || 0;
    const usedU = Number(a.used) || 0;
    const remU = Math.max(0, authU - usedU);
    const burnPct = authU > 0 ? Math.round((usedU / authU) * 100) : 0;
    const authVal = Math.round(authU * rateObj.rate);
    const usedVal = Math.round(usedU * rateObj.rate);
    const remVal = Math.round(remU * rateObj.rate);

    totalAuthorizedUnits += authU;
    totalUsedUnits += usedU;
    totalAuthorizedDollarValue += authVal;
    authUsedDollarValue += usedVal;

    return {
      id: a.id,
      code: a.code,
      label: rateObj.label,
      authorized: authU,
      used: usedU,
      remaining: remU,
      burnPct,
      ratePerUnit: rateObj.rate,
      ratePerHour: rateObj.hrRate,
      authorizedValue: authVal,
      usedValue: usedVal,
      remainingValue: remVal,
      atRisk: burnPct >= 80
    };
  });

  // Session-by-session claim ledger
  let recentSessionsBilled = 0;
  let recentSessionsReimbursed = 0;
  let recentSessionsPending = 0;
  let recentSessionsHeld = 0;
  let heldSessionsCount = 0;
  let pendingSessionsCount = 0;
  let signedSessionsCount = 0;

  const sortedSessions = [...rawSessions].sort((a, b) => String(b.start || '').localeCompare(String(a.start || '')));
  const sessionClaims = sortedSessions.map((s, idx) => {
    const usr = userMap[s.user_id] || {};
    const staffName = s.staff_name || usr.name || 'Assigned Clinician';
    const staffRole = s.staff_role || usr.role || 'RBT';
    const cptCode = staffRole === 'BCBA' ? '97155' : '97153';
    const rateObj = CPT_BILLING_RATES[cptCode] || CPT_BILLING_RATES['97153'];
    const units = Number(s.units) || 4;
    const hours = +(units * 0.25).toFixed(2);
    const billedAmount = +(units * rateObj.rate).toFixed(2);
    const allowedAmount = +(billedAmount * 0.94).toFixed(2);
    const isSigned = s.note_status === 'signed';
    const isPendingSign = s.note_status === 'pending_approval';

    let claimStatus = 'Held — Missing Session Note';
    let claimState = 'held';
    let reimbursedAmount = 0;
    let eraRef = '—';

    if (isSigned) {
      signedSessionsCount++;
      // First signed session is settled via ERA/EFT; newer signed sessions may be paid or in clearinghouse
      if (idx > 0 || sortedSessions.length === 1) {
        claimStatus = 'Reimbursed (ERA/EFT Paid)';
        claimState = 'paid';
        reimbursedAmount = Math.max(0, +(allowedAmount - copayAmount).toFixed(2));
        eraRef = `ERA-${88210 + Number(s.id)}`;
        recentSessionsReimbursed += reimbursedAmount;
      } else {
        claimStatus = 'Submitted (837P In Process)';
        claimState = 'pending';
        reimbursedAmount = 0;
        eraRef = `837P-${74100 + Number(s.id)}`;
        recentSessionsPending += billedAmount;
        pendingSessionsCount++;
      }
    } else if (isPendingSign) {
      claimStatus = 'Held — Pending BCBA Co-Sign';
      claimState = 'held';
      recentSessionsHeld += billedAmount;
      heldSessionsCount++;
    } else {
      claimStatus = 'Held — Missing RBT Note';
      claimState = 'held';
      recentSessionsHeld += billedAmount;
      heldSessionsCount++;
    }

    recentSessionsBilled += billedAmount;

    return {
      sessionId: s.id,
      claimId: `CLM-2026-${1040 + Number(s.id)}`,
      eraReference: eraRef,
      date: String(s.start || '').slice(0, 10),
      staffName,
      staffRole,
      cptCode,
      cptLabel: rateObj.label,
      units,
      hours,
      ratePerUnit: rateObj.rate,
      billedAmount: Math.round(billedAmount),
      allowedAmount: Math.round(allowedAmount),
      copayAmount: isSigned ? copayAmount : 0,
      reimbursedAmount: Math.round(reimbursedAmount),
      noteStatus: s.note_status || 'none',
      claimStatus,
      claimState
    };
  });

  // Combine authorization cycle historical claims with current session ledger so totals match used authorization units
  const priorSettledBilled = Math.max(0, authUsedDollarValue - Math.round(recentSessionsBilled));
  const priorSettledReimbursed = Math.round(priorSettledBilled * 0.92);

  const totalBilled = Math.round(priorSettledBilled + recentSessionsBilled);
  const totalAllowed = Math.round(totalBilled * 0.94);
  const totalReimbursed = Math.round(priorSettledReimbursed + recentSessionsReimbursed);
  const pendingPayerAmount = Math.round(recentSessionsPending);
  const heldAmount = Math.round(recentSessionsHeld);
  const patientBalance = copayAmount > 0 ? copayAmount * Math.max(1, signedSessionsCount) : 0;
  const reimbursementRatePct = totalBilled > 0 ? Math.min(100, Math.round((totalReimbursed / totalBilled) * 100)) : 92;

  const remainingUnits = Math.max(0, totalAuthorizedUnits - totalUsedUnits);
  const authBurnPct = totalAuthorizedUnits > 0 ? Math.round((totalUsedUnits / totalAuthorizedUnits) * 100) : 0;
  const hasAuthAtRisk = authorizations.some(a => a.atRisk);

  let billingStatus = 'Clean / Current';
  let billingStatusTone = 'ok';
  if (heldSessionsCount > 0) {
    billingStatus = `${heldSessionsCount} Claim${heldSessionsCount > 1 ? 's' : ''} Held ($${heldAmount})`;
    billingStatusTone = 'bad';
  } else if (hasAuthAtRisk) {
    billingStatus = 'Auth Near Limit (≥80%)';
    billingStatusTone = 'warn';
  } else if (pendingSessionsCount > 0) {
    billingStatus = 'Awaiting ERA Remittance';
    billingStatusTone = 'p';
  }

  return {
    clientId: c.id,
    clientName: c.name,
    dob: c.dob || (useDemoFallbacks ? 'On File' : ''),
    diagnosis: c.diagnosis || (useDemoFallbacks ? 'Autism Spectrum Disorder (F84.0)' : ''),
    guardian: c.guardian || (useDemoFallbacks ? 'Parent / Guardian' : ''),
    school: c.school || (useDemoFallbacks ? 'Clinic / School' : ''),
    insuranceRaw: rawIns,
    payerName,
    memberId,
    authNumber,
    planType,
    copayAmount,
    copayInfo,
    patientBalance,
    authEffective: rcmAuth ? (rcmAuth.effective_from || '') : (useDemoFallbacks ? '2026-07-01' : ''),
    authExpires: rcmAuth ? (rcmAuth.effective_to || '') : (useDemoFallbacks ? '2026-12-31' : ''),
    assignedTeam,
    assignedClinicians,
    totalAuthorizedUnits,
    totalUsedUnits,
    remainingUnits,
    authBurnPct,
    totalAuthorizedDollarValue,
    hasAuthAtRisk,
    totalBilled,
    totalAllowed,
    totalReimbursed,
    pendingPayerAmount,
    heldAmount,
    heldSessionsCount,
    pendingSessionsCount,
    signedSessionsCount,
    reimbursementRatePct,
    billingStatus,
    billingStatusTone,
    lastEraDate: getLocalDate(),
    authorizations,
    sessionClaims
  };
}

route('GET', '/api/dashboard', (u) => {
  const day = getLocalDate();
  const monthPrefix = day.slice(0, 7);
  const uClinic = getUserClinicId(u);
  const isSuper = u.role === 'SUPER_ADMIN';
  const matchClinic = (cid) => isSuper || (Number(cid) || 1) === uClinic;

  const allClients = all('SELECT * FROM clients').filter((c) => matchClinic(c.clinic_id));
  const clinicClientIds = new Set(allClients.map((c) => Number(c.id)));
  const allUsers = all('SELECT * FROM users').filter((usr) => isSuper ? usr.role !== 'SUPER_ADMIN' : (Number(usr.clinic_id) || 1) === uClinic);
  const clinicUserIds = new Set(allUsers.map((usr) => Number(usr.id)));

  let appts = all(`SELECT a.*, c.name client FROM appointments a JOIN clients c ON c.id=a.client_id WHERE a.start LIKE ? ORDER BY a.start`, day + '%');
  appts = appts.filter((a) => clinicClientIds.has(Number(a.client_id)) && canSeeClient(u, a.client_id) && (u.role !== 'RBT' || a.user_id === u.id));
  const incompleteNotes = all('SELECT s.id, s.client_id, s.user_id FROM sessions s WHERE s.note_status IN (\'none\',\'draft\',\'pending_approval\') AND s.end IS NOT NULL')
    .filter((s) => clinicClientIds.has(Number(s.client_id)) && canSeeClient(u, s.client_id) && (u.role === 'BCBA' || u.role === 'OWNER' || u.role === 'ADMIN' || u.role === 'SUPER_ADMIN' || s.user_id === u.id)).length;
  const auths = all('SELECT a.*, c.name client FROM authorizations a JOIN clients c ON c.id=a.client_id')
    .filter((a) => clinicClientIds.has(Number(a.client_id)) && canSeeClient(u, a.client_id) && a.used / a.authorized >= 0.8);
  const pendingApprovals = (u.role === 'BCBA' || u.role === 'OWNER' || u.role === 'ADMIN' || u.role === 'SUPER_ADMIN')
    ? (all('SELECT client_id FROM plans WHERE status=\'draft\'').filter((x) => clinicClientIds.has(Number(x.client_id))).length +
       all('SELECT client_id FROM stories WHERE status=\'draft\'').filter((x) => clinicClientIds.has(Number(x.client_id))).length)
    : 0;
  const pendingSign = (u.role === 'BCBA' || u.role === 'OWNER' || u.role === 'ADMIN' || u.role === 'SUPER_ADMIN')
    ? all('SELECT client_id FROM sessions WHERE note_status IN (\'draft\',\'pending_approval\')').filter((x) => clinicClientIds.has(Number(x.client_id))).length
    : 0;
  
  // Supervision metrics (current month, tenant-scoped)
  const rbtUserIds = new Set(allUsers.filter((x) => x.role === 'RBT').map((x) => x.id));
  const rbtSessions = all('SELECT * FROM sessions WHERE start LIKE ?', monthPrefix + '%').filter((s) => clinicClientIds.has(Number(s.client_id)) && rbtUserIds.has(s.user_id));
  const rbtDirectMinutes = rbtSessions.reduce((sum, s) => sum + (s.units ? s.units * 15 : 0), 0);
  const supLogs = all('SELECT * FROM supervision_logs WHERE ts LIKE ?', monthPrefix + '%').filter((l) => clinicClientIds.has(Number(l.client_id)));
  const supMinutes = supLogs.reduce((sum, s) => sum + (s.minutes || 0), 0);
  const supPct = rbtDirectMinutes > 0 ? Math.round((supMinutes / rbtDirectMinutes) * 100) : 0;
  const supervision = { rbtDirectMinutes, supMinutes, supPct, compliant: supPct >= 5 };

  // Common relational lookups (strictly scoped to user's clinic tenant)
  const clientMap = Object.fromEntries(allClients.map(c => [c.id, c]));
  const userMap = Object.fromEntries(allUsers.map(usr => [usr.id, usr]));
  const allSessions = all('SELECT * FROM sessions').filter((s) => clinicClientIds.has(Number(s.client_id)));
  const enrichedSessions = allSessions.map(s => ({
    ...s,
    client_name: (clientMap[s.client_id] || {}).name || 'Client',
    staff_name: (userMap[s.user_id] || {}).name || 'Staff',
    staff_role: (userMap[s.user_id] || {}).role || 'RBT'
  }));
  const allCompletedSessions = enrichedSessions.filter(s => Boolean(s.end));
  const completedThisMonth = allCompletedSessions.filter(s => String(s.start || '').startsWith(monthPrefix));

  // --- Persona 1: Owner KPI Telemetry (Business Performance & Gross Revenue) ---
  const CPT_RATES = {
    '97153': { rate: 16.25, hrRate: 65, label: 'Adaptive Behavior Treatment (1:1 Direct RBT)' },
    '97155': { rate: 31.25, hrRate: 125, label: 'Protocol Modification & Direction (BCBA)' },
    '97156': { rate: 27.50, hrRate: 110, label: 'Family Adaptive Guidance (BCBA)' },
    '97151': { rate: 35.00, hrRate: 140, label: 'Behavior Identification Assessment (BCBA)' }
  };

  let totalGrossRevenue = 0;
  let totalBillableUnits = 0;
  const cptRevenueBreakdown = {
    cpt97153: { code: '97153', units: 0, hours: 0, rate: 16.25, hrRate: 65, total: 0, label: CPT_RATES['97153'].label },
    cpt97155: { code: '97155', units: 0, hours: 0, rate: 31.25, hrRate: 125, total: 0, label: CPT_RATES['97155'].label },
    cpt97156: { code: '97156', units: 0, hours: 0, rate: 27.50, hrRate: 110, total: 0, label: CPT_RATES['97156'].label },
    cpt97151: { code: '97151', units: 0, hours: 0, rate: 35.00, hrRate: 140, total: 0, label: CPT_RATES['97151'].label }
  };

  completedThisMonth.forEach(s => {
    const units = Number(s.units) || 0;
    totalBillableUnits += units;
    const code = s.staff_role === 'BCBA' ? '97155' : '97153';
    const rateInfo = CPT_RATES[code] || CPT_RATES['97153'];
    totalGrossRevenue += units * rateInfo.rate;
    const key = `cpt${code}`;
    if (cptRevenueBreakdown[key]) {
      cptRevenueBreakdown[key].units += units;
      cptRevenueBreakdown[key].hours = +(cptRevenueBreakdown[key].units * 0.25).toFixed(1);
      cptRevenueBreakdown[key].total = Math.round(cptRevenueBreakdown[key].units * rateInfo.rate);
    }
  });

  const currentDayNum = Math.max(1, new Date().getDate());
  const projectedMonthlyRevenue = Math.round((totalGrossRevenue / currentDayNum) * 30);
  const totalBillableHours = +(totalBillableUnits * 0.25).toFixed(1);
  const targetCaseload = 10;
  const caseloadUtilizationPct = Math.min(100, Math.round((allClients.length / targetCaseload) * 100));
  const avgRevenuePerClient = allClients.length > 0 ? Math.round(totalGrossRevenue / allClients.length) : 0;

  const allAssignments = all('SELECT a.client_id, a.user_id, c.name client_name FROM assignments a JOIN clients c ON c.id=a.client_id');
  const staffUsers = allUsers.filter(usr => usr.role === 'BCBA' || usr.role === 'RBT');
  const agencyCompliance = buildAgencyComplianceDashboard(u, uClinic);
  const staffProfileById = Object.fromEntries((agencyCompliance.profiles || []).map((p) => [Number(p.user_id), p]));

  const staffProductivity = staffUsers.map(uStaff => {
    const staffSess = completedThisMonth.filter(s => s.user_id === uStaff.id);
    const uUnits = staffSess.reduce((sum, s) => sum + (s.units || 0), 0);
    const uHours = +(uUnits * 0.25).toFixed(1);
    const targetHours = uStaff.role === 'BCBA' ? 25 * 4 : 30 * 4;
    const utilPct = Math.min(100, Math.round((uHours / targetHours) * 100));

    const assignedMap = new Map();
    const explicitForStaff = allAssignments.filter(a => Number(a.user_id) === Number(uStaff.id) && clinicClientIds.has(Number(a.client_id)));
    if (uStaff.role === 'BCBA') {
      if (explicitForStaff.length) {
        explicitForStaff.forEach(a => assignedMap.set(a.client_id, { id: a.client_id, name: a.client_name, units: 0, hours: 0 }));
      } else {
        allClients.forEach(c => assignedMap.set(c.id, { id: c.id, name: c.name, units: 0, hours: 0 }));
      }
    } else {
      explicitForStaff.forEach(a => {
        assignedMap.set(a.client_id, { id: a.client_id, name: a.client_name, units: 0, hours: 0 });
      });
    }
    staffSess.forEach(s => {
      if (!assignedMap.has(s.client_id)) {
        assignedMap.set(s.client_id, { id: s.client_id, name: s.client_name || 'Client', units: 0, hours: 0 });
      }
      const entry = assignedMap.get(s.client_id);
      entry.units += (s.units || 0);
      entry.hours = +(entry.units * 0.25).toFixed(1);
    });
    const clients = Array.from(assignedMap.values());
    const clientNames = clients.map(c => c.name).join(', ') || 'Unassigned';
    const sp = staffProfileById[Number(uStaff.id)] || null;

    return {
      id: uStaff.id,
      name: uStaff.name,
      role: uStaff.role,
      jobTitle: sp ? sp.job_title : uStaff.role,
      employmentStatus: sp ? sp.employment_status : 'Active',
      credentialType: sp ? sp.credential_type : uStaff.role,
      certExpirationDate: sp ? sp.cert_expiration_date : '',
      complianceStatus: sp ? sp.compliance_status : 'pending_verification',
      complianceLabel: sp ? sp.compliance_label : 'Pending Verification',
      supervisingBcbaName: sp && sp.supervising_bcba ? sp.supervising_bcba.name : '',
      clients,
      clientNames,
      billableUnits: uUnits,
      billableHours: uHours,
      targetHours,
      utilizationPct: utilPct
    };
  });

  const allAuths = all('SELECT a.*, c.name client FROM authorizations a JOIN clients c ON c.id=a.client_id')
    .filter((a) => clinicClientIds.has(Number(a.client_id)));
  const totalAuthUnits = allAuths.reduce((sum, a) => sum + (a.authorized || 0), 0);
  const totalUsedAuthUnits = allAuths.reduce((sum, a) => sum + (a.used || 0), 0);
  const remainingAuthUnits = Math.max(0, totalAuthUnits - totalUsedAuthUnits);
  const overallBurnPct = totalAuthUnits > 0 ? Math.round((totalUsedAuthUnits / totalAuthUnits) * 100) : 0;
  const atRiskAuthsCount = allAuths.filter(a => (a.used / a.authorized) >= 0.8).length;

  const signedSessionsCount = completedThisMonth.filter(s => s.note_status === 'signed').length;
  const realizationRate = completedThisMonth.length > 0 ? Math.round((signedSessionsCount / completedThisMonth.length) * 100) : null;

  const owner = {
    totalRevenueMtd: Math.round(totalGrossRevenue),
    projectedMonthlyRevenue,
    totalBillableUnits,
    totalBillableHours,
    avgRevenuePerClient,
    realizationRate,
    cptRevenueBreakdown,
    caseloadCapacity: {
      activeClients: allClients.length,
      targetCaseload,
      utilizationPct: caseloadUtilizationPct
    },
    staffProductivity,
    credentialCompliance: {
      summary: agencyCompliance.summary,
      alerts: agencyCompliance.alerts.slice(0, 8),
      reminderDays: agencyCompliance.config.reminder_days
    },
    payerPipeline: {
      totalAuthorizedUnits: totalAuthUnits,
      totalUsedUnits: totalUsedAuthUnits,
      remainingUnits: remainingAuthUnits,
      overallBurnPct,
      atRiskCount: atRiskAuthsCount
    },
    inboundPipeline: (() => {
      if (!isPlatformAdmin(u)) {
        return { totalLeads: 0, newLeadsCount: 0, measurePmProspectsCount: 0, demoScheduledCount: 0 };
      }
      const allLeadsList = all('SELECT * FROM leads ORDER BY id DESC') || [];
      return {
        totalLeads: allLeadsList.length,
        newLeadsCount: allLeadsList.filter(l => !l.status || l.status === 'new').length,
        measurePmProspectsCount: allLeadsList.filter(l => String(l.current_software || '').toLowerCase().includes('measurepm')).length,
        demoScheduledCount: allLeadsList.filter(l => l.status === 'demo_scheduled').length
      };
    })(),
    licensingSummary: (() => {
      const licPayload = buildLicensingPayload(u);
      const pLic = licPayload.primaryLicense;
      return {
        clinicName: pLic ? pLic.clinic_name : 'Effective Behavioral Approach',
        tier: pLic ? pLic.tier : 'growth',
        status: pLic ? pLic.status : (PRODUCTION_MODE ? 'pending' : 'active'),
        licenseKey: pLic ? pLic.license_key : '',
        isLockedOut: pLic ? pLic.isLockedOut : false,
        activeClients: pLic ? pLic.activeClients : allClients.length,
        maxClients: pLic ? pLic.max_clients : 40,
        activeSeats: pLic ? pLic.activeSeats : staffUsers.length,
        maxSeats: pLic ? pLic.max_seats : 20,
        allAgreementsSigned: pLic ? pLic.allAgreementsSigned : false,
        paymentStatus: pLic ? (pLic.payment_status || 'pending') : (PRODUCTION_MODE ? 'pending' : 'paid'),
        trialEndsAt: pLic ? (pLic.trial_ends_at || '') : '',
        portfolioMrr: licPayload.portfolioSummary.totalLicensingMrr,
        portfolioArr: licPayload.portfolioSummary.totalLicensingArr,
        totalLicensedClinics: licPayload.portfolioSummary.totalLicenses
      };
    })()
  };

  // --- Persona 2: BCBA KPI Telemetry (Client Progress & Behavior Patterns) ---
  const allGoals = all('SELECT * FROM goals').filter((g) => clinicClientIds.has(Number(g.client_id))).map(goalProgress);
  const activeGoalsList = allGoals.filter(g => g.status === 'active');
  const masteredGoalsList = allGoals.filter(g => g.status === 'mastered');
  const criteriaMetAlerts = allGoals.filter(g => g.mastery_met && g.status !== 'mastered').map(g => ({
    goalId: g.id,
    clientId: g.client_id,
    clientName: (clientMap[g.client_id] || {}).name || 'Client',
    title: g.title,
    avgPct: g.current,
    numDenom: g.currentNumDenom || `${g.current}%`
  }));
  const stalledAlerts = allGoals.filter(g => g.stalled && g.status !== 'mastered').map(g => ({
    goalId: g.id,
    clientId: g.client_id,
    clientName: (clientMap[g.client_id] || {}).name || 'Client',
    title: g.title,
    currentPct: g.current,
    baselinePct: g.baseline,
    numDenom: g.currentNumDenom || `${g.current}%`
  }));
  const regressionAlerts = allGoals.filter(g => g.regression).map(g => ({
    goalId: g.id,
    clientId: g.client_id,
    clientName: (clientMap[g.client_id] || {}).name || 'Client',
    title: g.title,
    currentPct: g.current
  }));

  const allAbc = all('SELECT * FROM abc_logs').filter((x) => clinicClientIds.has(Number(x.client_id)));
  const caseloadAbcSummary = buildAbcSummary(allAbc);
  const allPlans = all('SELECT * FROM plans').filter((x) => clinicClientIds.has(Number(x.client_id)));

  const bcbaClientProfiles = allClients.map(c => {
    const cGoals = allGoals.filter(g => Number(g.client_id) === Number(c.id));
    const cActiveGoals = cGoals.filter(g => g.status === 'active');
    const cMasteredGoals = cGoals.filter(g => g.status === 'mastered');
    const cCriteriaMet = cGoals.filter(g => g.mastery_met && g.status !== 'mastered');
    const cStalled = cGoals.filter(g => g.stalled && g.status !== 'mastered');
    const scoredGoals = cActiveGoals.filter(g => typeof g.current === 'number');
    const avgSkillScorePct = scoredGoals.length
      ? Math.round(scoredGoals.reduce((sum, g) => sum + g.current, 0) / scoredGoals.length)
      : 0;

    const cAbc = allAbc.filter(l => Number(l.client_id) === Number(c.id));
    const cAbcSum = buildAbcSummary(cAbc);
    const primaryFunction = cAbcSum.dominantFunction ? cAbcSum.dominantFunction.name : (PRODUCTION_MODE ? '' : 'Escape');

    const cPlans = allPlans.filter(p => Number(p.client_id) === Number(c.id));
    const bipStatus = cPlans.some(p => p.status === 'approved') ? 'Approved' : (cPlans.length ? 'Draft' : 'None');

    const cSessions = allCompletedSessions.filter(s => Number(s.client_id) === Number(c.id));
    const pendingCoSignCount = cSessions.filter(s => s.note_status === 'pending_approval' || s.note_status === 'draft').length;

    const cAuths = allAuths.filter(a => Number(a.client_id) === Number(c.id));
    const cAuthTotal = cAuths.reduce((sum, a) => sum + (a.authorized || 0), 0);
    const cAuthUsed = cAuths.reduce((sum, a) => sum + (a.used || 0), 0);
    const authBurnPct = cAuthTotal > 0 ? Math.round((cAuthUsed / cAuthTotal) * 100) : 0;

    const assignedRbts = allAssignments
      .filter(a => Number(a.client_id) === Number(c.id))
      .map(a => (userMap[a.user_id] || {}).name)
      .filter(Boolean);

    return {
      id: c.id,
      name: c.name,
      dob: c.dob || (PRODUCTION_MODE ? '' : 'On File'),
      diagnosis: c.diagnosis || (PRODUCTION_MODE ? '' : 'Autism Spectrum Disorder'),
      guardian: c.guardian || (PRODUCTION_MODE ? '' : 'Parent / Guardian'),
      school: c.school || (PRODUCTION_MODE ? '' : 'Clinic / School'),
      communication: c.communication || (PRODUCTION_MODE ? '' : 'Vocal'),
      reinforcers: c.reinforcers || (PRODUCTION_MODE ? '' : 'LEGO, bubbles, sensory swing'),
      sensory: c.sensory || '',
      triggers: c.triggers || '',
      assignedRbts: assignedRbts,
      activeGoalsCount: cActiveGoals.length,
      masteredGoalsCount: cMasteredGoals.length,
      criteriaMetCount: cCriteriaMet.length,
      stalledCount: cStalled.length,
      avgSkillScorePct,
      topGoals: cActiveGoals.slice(0, 3).map(g => ({
        id: g.id,
        title: g.title,
        domain: g.domain || 'Communication / Manding',
        current: g.current ?? g.baseline ?? 0,
        target: g.target ?? 80,
        masteryMet: !!g.mastery_met,
        stalled: !!g.stalled
      })),
      abcCount: cAbc.length,
      primaryFunction,
      bipStatus,
      pendingCoSignCount,
      authBurnPct
    };
  });

  const bcbaTodaySessions = all(`SELECT a.*, c.name client, u.name staff_name, u.role staff_role FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id WHERE a.start LIKE ? ORDER BY a.start`, `${day}%`)
    .filter((a) => clinicClientIds.has(Number(a.client_id)) && canSeeClient(u, a.client_id))
    .map(a => {
    const sess = get('SELECT id, end FROM sessions WHERE appointment_id=?', a.id);
    const isBcbaSession = (a.role === 'BCBA' || a.staff_role === 'BCBA');
    return {
      appointmentId: a.id,
      clientId: a.client_id,
      clientName: a.client,
      staffId: a.user_id,
      staffName: a.staff_name || 'Unassigned Clinician',
      role: a.role || a.staff_role || 'BCBA',
      cptCode: isBcbaSession ? '97155' : '97153',
      serviceType: isBcbaSession ? 'BCBA Supervision & Protocol Mod (97155)' : 'Supervised RBT 1:1 Session (97153)',
      timeWindow: `${a.start.slice(11)} – ${a.end.slice(11)}`,
      setting: a.setting || 'Clinic',
      status: sess ? (sess.end ? 'Completed' : 'In Session') : 'Scheduled',
      sessionId: sess ? sess.id : null
    };
  });

  const currentBcbaUser = u.role === 'BCBA' ? u : (allUsers.find((x) => x.role === 'BCBA') || null);
  const bcbaSelfProfile = currentBcbaUser ? (staffProfileById[Number(currentBcbaUser.id)] || hydrateStaffProfile(u, currentBcbaUser)) : null;

  const clinicFidelityLogs = all('SELECT * FROM fidelity_ioa_logs').filter((l) => clinicClientIds.has(Number(l.client_id)));
  const fidelityVals = clinicFidelityLogs.map((l) => Number(l.fidelity_pct)).filter((v) => Number.isFinite(v) && v >= 0);
  const ioaVals = clinicFidelityLogs.map((l) => Number(l.ioa_pct)).filter((v) => Number.isFinite(v) && v >= 0);
  const avgFidelity = fidelityVals.length ? Math.round(fidelityVals.reduce((s, v) => s + v, 0) / fidelityVals.length) : null;
  const avgIoa = ioaVals.length ? Math.round(ioaVals.reduce((s, v) => s + v, 0) / ioaVals.length) : null;
  const hasAbcData = caseloadAbcSummary.total > 0;

  const bcbaKpi = {
    staffProfile: bcbaSelfProfile,
    teamProfiles: (agencyCompliance.profiles || []).filter((p) => ['RBT', 'BCBA'].includes(p.role)),
    complianceSummary: agencyCompliance.summary,
    complianceAlerts: agencyCompliance.alerts.slice(0, 6),
    todaySessions: bcbaTodaySessions,
    clientProfiles: bcbaClientProfiles,
    clientProgress: {
      activeProgramsCount: activeGoalsList.length,
      masteredCount: masteredGoalsList.length,
      criteriaMetAlerts,
      stalledAlerts,
      regressionAlerts
    },
    behaviorPatterns: {
      totalMaladaptiveEvents: caseloadAbcSummary.total,
      pctChange: hasAbcData && caseloadAbcSummary.reductionMetrics ? caseloadAbcSummary.reductionMetrics.pctChange : null,
      trendDirection: hasAbcData && caseloadAbcSummary.reductionMetrics ? caseloadAbcSummary.reductionMetrics.trendDirection : null,
      dominantFunction: hasAbcData && caseloadAbcSummary.dominantFunction ? `${caseloadAbcSummary.dominantFunction.name} (${caseloadAbcSummary.dominantFunction.pct}%)` : null,
      functionDistribution: caseloadAbcSummary.functions || { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 },
      peakDisruptionWindow: hasAbcData && caseloadAbcSummary.scatterplot && caseloadAbcSummary.scatterplot.peakWindow ? caseloadAbcSummary.scatterplot.peakWindow : null,
      averageTreatmentIntegrityFidelity: avgFidelity,
      averageIoaAgreement: avgIoa
    }
  };

  // --- Persona 3: RBT KPI Telemetry (Assigned Tasks, Compact Schedule, Requirements & Training) ---
  const currentRbtUser = u.role === 'RBT' ? u : (allUsers.find(x => x.role === 'RBT') || { id: 2, name: 'RBT' });
  const currentRbtId = currentRbtUser.id;
  const dayDow = isoDateWeekday(day);
  const weekStartIso = isoDateAddDays(day, dayDow === 0 ? -6 : 1 - dayDow);
  const weekEndIso = isoDateAddDays(weekStartIso, 6);
  const rawRbtAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id ORDER BY a.start')
    .filter((a) => Number(a.user_id) === Number(currentRbtId) && canSeeClient(u, a.client_id));
  const enrichedRbtWeek = enrichScheduleAppointments(u, rawRbtAppts)
    .filter((a) => {
      const dStr = String(a.start || '').slice(0, 10);
      return a.status !== 'cancelled' && dStr >= weekStartIso && dStr <= weekEndIso;
    })
    .map((a) => ({
      appointmentId: a.id,
      id: a.id,
      clientId: a.client_id,
      clientName: a.client,
      userId: a.user_id,
      staffName: a.staff,
      date: String(a.start || '').slice(0, 10),
      start: a.start,
      end: a.end,
      timeWindow: `${String(a.start || '').slice(11, 16)} – ${String(a.end || '').slice(11, 16)}`,
      setting: a.setting || 'School',
      location_detail: a.location_detail || '',
      address: a.address || '',
      meeting_point: a.meeting_point || '',
      series_id: a.series_id || '',
      status: a.session ? (a.session.end ? 'Completed' : 'In Session') : (a.status === 'paused' ? 'Paused' : 'Scheduled'),
      sessionId: a.session ? a.session.id : null,
      note_status: a.session ? (a.session.note_status || 'none') : 'none',
      bcba_attending: Boolean(a.bcba_attending),
      bcba_name: a.bcba_name || '',
      bcba_attend_start: a.bcba_attend_start || '',
      bcba_attend_end: a.bcba_attend_end || '',
      bcba_attend_mode: a.bcba_attend_mode || '',
      bcba_attend_note: a.bcba_attend_note || ''
    }));
  const rbtTodayAppts = enrichedRbtWeek.filter((a) => a.date === day);

  const todayTrials = all(`SELECT t.* FROM trials t WHERE t.ts LIKE ? AND t.user_id=?`, `${day}%`, currentRbtId);
  const completedTrialsToday = todayTrials.length;
  const assignedClientIds = all('SELECT client_id FROM assignments WHERE user_id=?', currentRbtId).map(a => a.client_id);
  const rbtGoals = allGoals.filter(g => g.status === 'active' && assignedClientIds.includes(g.client_id));
  const pendingTargetsCount = Math.max(0, rbtGoals.length - new Set(todayTrials.map(t => t.goal_id)).size);

  const taskAnalysesList = all('SELECT ta.*, c.name client_name FROM task_analyses ta JOIN clients c ON c.id=ta.client_id WHERE ta.status=\'active\'')
    .filter((ta) => clinicClientIds.has(Number(ta.client_id)) && (u.role !== 'RBT' || assignedClientIds.includes(Number(ta.client_id))));
  const rbtFidelityLogs = clinicFidelityLogs
    .filter((l) => Number(l.rbt_id) === Number(currentRbtId))
    .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')) || (Number(b.id) || 0) - (Number(a.id) || 0));
  const latestRbtFidelity = rbtFidelityLogs[0] || null;

  const rbtDirectMin = completedThisMonth.filter(s => s.user_id === currentRbtId).reduce((sum, s) => sum + (s.units ? s.units * 15 : 0), 0);
  const rbtSupMin = all('SELECT * FROM supervision_logs WHERE rbt_id=? AND ts LIKE ?', currentRbtId, `${monthPrefix}%`).reduce((sum, s) => sum + (s.minutes || 0), 0);
  const personalSupPct = rbtDirectMin > 0 ? Math.round((rbtSupMin / rbtDirectMin) * 100) : 0;
  const hoursNeededFor5Pct = Math.max(0, +((rbtDirectMin * 0.05 - rbtSupMin) / 60).toFixed(1));

  const driveCfg = getDriveTimeConfig(uClinic);
  const canViewDriveTime = canAccessDriveTime(u, driveCfg);
  const canManageDrive = canManageDriveTime(u, driveCfg);
  const rbtWeekDrive = canViewDriveTime
    ? computeDriveTimeReport(u, { start: weekStartIso, end: weekEndIso, user_id: currentRbtId })
    : null;
  const monthDrive = canViewDriveTime
    ? computeDriveTimeReport(u, {})
    : null;

  const rbtSelfProfile = currentRbtUser && currentRbtUser.id
    ? (staffProfileById[Number(currentRbtUser.id)] || hydrateStaffProfile(u, currentRbtUser))
    : null;

  const rbtKpi = {
    rbtId: currentRbtId,
    rbtName: currentRbtUser.name || 'RBT',
    staffProfile: rbtSelfProfile,
    todayDate: day,
    weekStart: weekStartIso,
    weekEnd: weekEndIso,
    todayTasks: rbtTodayAppts,
    weekSchedule: enrichedRbtWeek,
    canViewDriveTime,
    canManageDriveTime: canManageDrive,
    driveSegments: rbtWeekDrive ? rbtWeekDrive.segments : [],
    driveSummary: rbtWeekDrive ? {
      legCount: rbtWeekDrive.totals.activeLegs,
      approvedLegs: rbtWeekDrive.totals.approvedLegs,
      totalMinutes: rbtWeekDrive.totals.totalMinutes,
      totalCompensation: rbtWeekDrive.totals.totalCompensation,
      skippedNonSequentialCount: rbtWeekDrive.skippedNonSequentialCount,
      maxGapMin: driveCfg.max_auto_gap_min,
      maxPaidMin: driveCfg.max_paid_drive_min,
      hourlyRate: driveCfg.hourly_rate,
      includeSplitShift: driveCfg.include_split_shift_allowance,
      enabled: driveCfg.enabled
    } : null,
    dataRequirements: {
      requiredTrialsPerSession: 25,
      completedTrialsToday,
      pendingTargetCount: pendingTargetsCount,
      activeGoalsCount: rbtGoals.length,
      taskAnalyses: taskAnalysesList.map(ta => ({ id: ta.id, title: ta.title, clientName: ta.client_name }))
    },
    trainingAndSupervision: {
      directHours: +(rbtDirectMin / 60).toFixed(1),
      supervisionHours: +(rbtSupMin / 60).toFixed(1),
      personalSupPct,
      compliant: personalSupPct >= 5,
      hoursNeededFor5Pct,
      latestFidelityScore: latestRbtFidelity && Number.isFinite(Number(latestRbtFidelity.fidelity_pct)) ? Number(latestRbtFidelity.fidelity_pct) : null,
      latestFeedback: latestRbtFidelity ? String(latestRbtFidelity.notes || '') : ''
    }
  };

  // --- Persona 4: Administrator KPI Telemetry (Missing Notes, Discrepancies, Billing) ---
  const missingNotesList = allCompletedSessions.filter(s => s.note_status === 'none' || s.note_status === 'draft').map(s => {
    const elapsedHours = s.end ? Math.max(1, Math.round((Date.now() - new Date(s.end).getTime()) / 3600000)) : 1;
    return {
      sessionId: s.id,
      clientName: s.client_name,
      staffName: s.staff_name,
      date: String(s.start || '').slice(0, 10),
      units: s.units || 0,
      elapsedHours,
      isDelinquent: elapsedHours >= 24
    };
  });

  const pendingSignList = allCompletedSessions.filter(s => s.note_status === 'pending_approval').map(s => ({
    sessionId: s.id,
    clientName: s.client_name,
    staffName: s.submitted_by || s.staff_name,
    date: String(s.start || '').slice(0, 10),
    units: s.units || 0,
    submittedAt: s.rbt_signed_at || s.start
  }));

  const nowIso = new Date().toISOString();
  const unstartedList = all(`SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id WHERE a.start < ? AND a.start LIKE ?`, nowIso, `${day}%`).filter(a => {
    return clinicClientIds.has(Number(a.client_id)) && !get('SELECT id FROM sessions WHERE appointment_id=?', a.id);
  }).map(a => ({
    appointmentId: a.id,
    clientName: a.client,
    staffName: a.staff,
    scheduledTime: `${a.start.slice(11)} – ${a.end.slice(11)}`,
    setting: a.setting || 'School'
  }));

  const claimsReadyList = completedThisMonth.filter(s => s.note_status === 'signed');
  const claimsReadyTotalUnits = claimsReadyList.reduce((sum, s) => sum + (s.units || 0), 0);
  let claimsReadyTotalRevenue = 0;
  claimsReadyList.forEach(s => {
    const code = s.staff_role === 'BCBA' ? '97155' : '97153';
    claimsReadyTotalRevenue += (s.units || 0) * (CPT_RATES[code]?.rate || 16.25);
  });

  // Administrative Client Billing & Reimbursement Snapshots
  const allAssignmentsWithUser = all('SELECT a.client_id, a.user_id, u.name user_name, u.role user_role FROM assignments a JOIN users u ON u.id=a.user_id');
  const clientBillingSnapshots = allClients.map(c =>
    buildClientBillingSnapshot(c, allUsers, allAuths, allCompletedSessions, allAssignmentsWithUser)
  );
  owner.clientBillingSnapshots = clientBillingSnapshots;

  const turnaroundSamples = allCompletedSessions
    .filter((s) => s.note_status === 'signed' && s.end && s.bcba_signed_at)
    .map((s) => {
      const endMs = new Date(s.end).getTime();
      const signMs = new Date(s.bcba_signed_at).getTime();
      return (Number.isFinite(endMs) && Number.isFinite(signMs) && signMs >= endMs) ? (signMs - endMs) / 3600000 : null;
    })
    .filter((v) => v !== null);
  const avgTurnaroundHours = turnaroundSamples.length
    ? +(turnaroundSamples.reduce((sum, v) => sum + v, 0) / turnaroundSamples.length).toFixed(1)
    : null;

  const adminKpi = {
    documentationDelinquency: {
      missingNotesCount: missingNotesList.length,
      missingNotesList,
      pendingBcbaSignCount: pendingSignList.length,
      pendingSignList,
      avgTurnaroundHours
    },
    sessionDiscrepancies: {
      unstartedAppointmentsCount: unstartedList.length,
      unstartedList,
      activeIncompleteCount: allSessions.filter(s => !s.end && (Date.now() - new Date(s.start).getTime()) > 14400000).length
    },
    billingAndClaims: {
      claimsReadyCount: claimsReadyList.length,
      claimsReadyUnits: claimsReadyTotalUnits,
      claimsReadyRevenue: Math.round(claimsReadyTotalRevenue),
      authorizationsAtRisk: allAuths.filter(a => (a.used / a.authorized) >= 0.8).map(a => ({
        id: a.id,
        clientName: a.client,
        code: a.code,
        authorized: a.authorized,
        used: a.used,
        burnPct: Math.round((a.used / a.authorized) * 100)
      })),
      auditFlagsCount: 0,
      clientBillingSnapshots
    },
    clientBillingSnapshots,
    credentialCompliance: {
      summary: agencyCompliance.summary,
      alerts: agencyCompliance.alerts.slice(0, 8)
    }
  };

  const driveTimeSummary = canViewDriveTime && monthDrive
    ? {
        canView: true,
        canManage: canManageDrive,
        readOnly: !canManageDrive,
        enabled: driveCfg.enabled,
        maxGapMin: driveCfg.max_auto_gap_min,
        maxPaidMin: driveCfg.max_paid_drive_min,
        hourlyRate: driveCfg.hourly_rate,
        includeSplitShift: driveCfg.include_split_shift_allowance,
        period: monthDrive.period,
        totals: monthDrive.totals,
        skippedNonSequentialCount: monthDrive.skippedNonSequentialCount
      }
    : { canView: false, canManage: false, readOnly: true };

  return {
    appts,
    rbt: appts.filter((a) => a.role === 'RBT').length,
    bcba: appts.filter((a) => a.role === 'BCBA').length,
    incompleteNotes,
    auths,
    pendingApprovals,
    pendingSign,
    supervision,
    owner,
    bcbaKpi,
    rbtKpi,
    adminKpi,
    driveTimeSummary
  };
}, {});

function enrichBehaviorProgram(bp, clientEvents = [], clientAbcLogs = []) {
  if (!bp) return null;
  let versionHistory = parse(bp.version_history_json);
  if (!Array.isArray(versionHistory) || !versionHistory.length) {
    versionHistory = buildInitialBehaviorHistory(bp);
  }
  const linkedEvents = (clientEvents || []).filter(
    (ev) => (ev.behavior_id && Number(ev.behavior_id) === Number(bp.id)) || ev.behavior_name === bp.name || ev.behavior === bp.name
  );
  const linkedAbc = (clientAbcLogs || []).filter((l) => l.behavior === bp.name);
  const histMeasTypes = [...new Set(linkedEvents.map((e) => e.measurement_type || 'frequency'))];
  const parsedMethods = parse(bp.measurement_methods_json);
  const normMethods = G.validateAndNormalizeMeasurementMethods(parsedMethods, bp, { strictValidation: false }).methods;
  const clientSessions = bp.client_id ? all('SELECT * FROM sessions WHERE client_id=?', bp.client_id) : [];
  const streamsInfo = G.buildBehaviorDataStreamsByMethod(
    { ...bp, measurement_methods: normMethods },
    linkedEvents,
    linkedAbc,
    clientSessions
  );

  return {
    ...bp,
    operational_definition: bp.operational_definition || bp.definition || '',
    definition: bp.definition || bp.operational_definition || '',
    onset_criteria: bp.onset_criteria || '',
    offset_criteria: bp.offset_criteria || '',
    examples: bp.examples || '',
    non_examples: bp.non_examples || '',
    function_hypothesis: bp.function_hypothesis || 'Escape',
    measurement_type: bp.measurement_type || (normMethods[0] && normMethods[0].method) || 'frequency',
    measurement_methods: normMethods,
    data_streams: streamsInfo.streamsByKey,
    data_streams_list: streamsInfo.streamsList,
    intensity_criteria: bp.intensity_criteria || 'Mild / Moderate / Severe',
    baseline_data: bp.baseline_data || (bp.baseline_rate ? `${bp.baseline_rate}` : ''),
    baseline_rate: Number(bp.baseline_rate) || 0,
    target_rate: Number(bp.target_rate) || 0,
    reduction_goal: bp.reduction_goal || '',
    replacement_skill_goal: bp.replacement_skill_goal || '',
    mastery_criteria: bp.mastery_criteria || '',
    status: bp.status || 'active',
    version: Number(bp.version) || versionHistory.length || 1,
    version_history: versionHistory,
    updated_at: bp.updated_at || (versionHistory[versionHistory.length - 1] && versionHistory[versionHistory.length - 1].ts) || '',
    updated_by: bp.updated_by || (versionHistory[versionHistory.length - 1] && versionHistory[versionHistory.length - 1].modified_by) || 'Clinician',
    historical_event_count: linkedEvents.length,
    historical_abc_count: linkedAbc.length,
    total_historical_records: linkedEvents.length + linkedAbc.length,
    historical_measurement_types: histMeasTypes
  };
}

route('GET', '/api/clients', (u, _b, _p, ctx) => {
  const includeArchived = Boolean(ctx && ctx.query && ctx.query.include_archived === '1');
  const list = visibleClients(u).filter((c) => includeArchived || String(c.status || 'active') !== 'archived');
  if (u.role === 'PARENT') return PRODUCTION_MODE ? list.map(({ id, name }) => ({ id, name })) : list;
  const allUsersList = all('SELECT * FROM users');
  const userMap = Object.fromEntries(allUsersList.map(usr => [usr.id, usr]));
  const allGoalsList = all('SELECT * FROM goals').map(goalProgress);
  const allAbcList = all('SELECT * FROM abc_logs ORDER BY id DESC');
  const allBehPrograms = all('SELECT * FROM behavior_programs');
  const allBehEvents = all('SELECT * FROM behavior_events ORDER BY id DESC');
  const allPlansList = all('SELECT * FROM plans').map(x => ({ ...x, data: parse(x.data) }));
  const allAuthsList = all('SELECT * FROM authorizations');
  const allSessionsList = all('SELECT * FROM sessions');
  const allFidelityLogs = all('SELECT * FROM fidelity_ioa_logs');
  const allAssignList = all('SELECT a.client_id, a.user_id, u.name user_name, u.role user_role FROM assignments a JOIN users u ON u.id=a.user_id');

  return list.map(c => {
    const cGoals = allGoalsList.filter(g => Number(g.client_id) === Number(c.id));
    const activeGoals = cGoals.filter(g => g.status === 'active');
    const masteredGoals = cGoals.filter(g => g.status === 'mastered');
    const criteriaMet = cGoals.filter(g => g.mastery_met && g.status !== 'mastered');
    const stalled = cGoals.filter(g => g.stalled && g.status !== 'mastered');
    const scored = activeGoals.filter(g => typeof g.current === 'number');
    const avgSkillPct = scored.length ? Math.round(scored.reduce((s, g) => s + g.current, 0) / scored.length) : 0;

    const cAbc = allAbcList.filter(l => Number(l.client_id) === Number(c.id));
    const abcSum = buildAbcSummary(cAbc);
    const cBehEvs = allBehEvents.filter(ev => Number(ev.client_id) === Number(c.id)).map(ev => ({
      ...ev,
      behavior: ev.behavior_name || ev.behavior || 'Target Behavior'
    }));
    const cBehProgs = allBehPrograms
      .filter(bp => Number(bp.client_id) === Number(c.id))
      .map(bp => enrichBehaviorProgram(bp, cBehEvs, cAbc));
    const cSess = allSessionsList.filter(s => Number(s.client_id) === Number(c.id));
    const todayPrefix = getLocalDate();
    const todayApptsCount = all('SELECT id, client_id, start, status FROM appointments WHERE client_id=?', c.id)
      .filter((a) => String(a.start || '').slice(0, 10) === todayPrefix && String(a.status || 'scheduled') !== 'cancelled').length;
    const totalSessionMins = Math.max(60, cSess.reduce((acc, s) => acc + ((s.units || 4) * 15), 0));
    const behSum = G.summarizeBehaviorEvents(cBehEvs, totalSessionMins);

    const cPlans = allPlansList.filter(p => Number(p.client_id) === Number(c.id));
    const topPlan = cPlans.find(p => p.status === 'approved') || cPlans[0] || null;

    const billSnap = buildClientBillingSnapshot(c, allUsersList, allAuthsList, cSess.filter(s => s.end !== null), allAssignList);
    const assignedRbts = allAssignList
      .filter(a => Number(a.client_id) === Number(c.id))
      .map(a => a.user_name || (userMap[a.user_id] || {}).name)
      .filter(Boolean);

    const cFidLogs = allFidelityLogs.filter(fl => Number(fl.client_id) === Number(c.id));
    const avgFidelityPct = cFidLogs.length
      ? Math.round(cFidLogs.reduce((acc, fl) => acc + (Number(fl.fidelity_pct) || 0), 0) / cFidLogs.length)
      : null;
    const avgIoaPct = cFidLogs.length
      ? Math.round(cFidLogs.reduce((acc, fl) => acc + (Number(fl.ioa_pct) || 0), 0) / cFidLogs.length)
      : null;

    return {
      ...c,
      status: String(c.status || 'active'),
      assignedRbts: assignedRbts,
      record360: {
        todaySessionsCount: todayApptsCount,
        avgFidelityPct,
        avgIoaPct,
        goalsSummary: {
          activeCount: activeGoals.length,
          masteredCount: masteredGoals.length,
          criteriaMetCount: criteriaMet.length,
          stalledCount: stalled.length,
          avgSkillPct,
          domainsBreakdown: summarizeGoalsByDomain(cGoals),
          goals: cGoals.map(g => ({
            id: g.id,
            title: g.title,
            domain: g.domain || 'Communication / Manding',
            baseline: g.baseline ?? 20,
            current: g.current ?? g.baseline ?? 20,
            target: g.target ?? 80,
            status: g.status || 'active',
            masteryMet: !!g.mastery_met,
            stalled: !!g.stalled,
            indepNumDenom: g.indep_num_denom || '0/0'
          }))
        },
        behavior360: {
          programs: cBehProgs,
          byBehavior: (behSum && behSum.byBehavior) || {},
          totalEvents: (behSum && behSum.totalEvents) || 0,
          ratePerHour: (behSum && behSum.overallRatePerHr) || 0,
          avgDurationSec: (behSum && behSum.avgDurationSec) || 0,
          avgLatencySec: (behSum && behSum.avgLatencySec) || 0,
          avgIrtSec: (behSum && behSum.avgIrtSec) || 0,
          intervalPct: (behSum && behSum.intervalPct) ?? null,
          intervalNumDenom: (behSum && behSum.intervalNumDenom) || '0/0',
          abcCount: cAbc.length,
          functions: abcSum.functions || { Escape: 0, Attention: 0, Tangible: 0, Sensory: 0 },
          dominantFunction: abcSum.dominantFunction ? abcSum.dominantFunction.name : 'Escape',
          dominantFunctionPct: abcSum.dominantFunction ? abcSum.dominantFunction.pct : 0,
          pctChange: abcSum.reductionMetrics ? abcSum.reductionMetrics.pctChange : 0,
          peakWindow: (abcSum.total > 0 && abcSum.scatterplot && abcSum.scatterplot.peakWindow) ? abcSum.scatterplot.peakWindow.label : null,
          peakWindowObj: (abcSum.total > 0 && abcSum.scatterplot && abcSum.scatterplot.peakWindow) ? abcSum.scatterplot.peakWindow : null
        },
        bip360: {
          status: topPlan ? topPlan.status : 'none',
          behavior: topPlan ? topPlan.behavior : 'Target Behavior',
          replacement: topPlan && topPlan.data ? topPlan.data.replacement : 'Prompted functional communication request (FCT)',
          definition: topPlan && topPlan.data ? topPlan.data.definition : ''
        },
        billing360: {
          payerName: billSnap.payerName,
          authNumber: billSnap.authNumber,
          copayInfo: billSnap.copayInfo,
          totalAuthorizedUnits: billSnap.totalAuthorizedUnits,
          totalUsedUnits: billSnap.totalUsedUnits,
          remainingUnits: billSnap.remainingUnits,
          authBurnPct: billSnap.authBurnPct,
          totalBilled: billSnap.totalBilled,
          totalReimbursed: billSnap.totalReimbursed,
          reimbursementRatePct: billSnap.reimbursementRatePct,
          heldSessionsCount: billSnap.heldSessionsCount
        }
      }
    };
  });
});
route('POST', '/api/clients', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN'); if (!b.name) bad(400, 'Name required');
  const uClinic = u.role === 'SUPER_ADMIN' ? (Number(b.clinic_id) || 1) : getUserClinicId(u);
  assertClinicBaaExecuted(u, uClinic);
  const clinicLic = getClinicLicense(uClinic);
  if (clinicLic) {
    const currentClients = all('SELECT id,clinic_id,status FROM clients').filter((c) => (Number(c.clinic_id) || 1) === uClinic && String(c.status || 'active') !== 'archived').length;
    if (currentClients >= Number(clinicLic.max_clients)) {
      bad(403, `License Client Cap Reached (${clinicLic.max_clients} active clients max on ${clinicLic.tier.toUpperCase()} tier). Upgrade clinic license or increase the Per-Client Cap.`);
    }
  }
  let validParentId = null;
  if (b.parent_id !== undefined && b.parent_id !== null && b.parent_id !== '') {
    const pUser = get('SELECT id,role,clinic_id,status FROM users WHERE id=?', Number(b.parent_id));
    if (!pUser || pUser.role !== 'PARENT' || (Number(pUser.clinic_id) || 1) !== uClinic || String(pUser.status || 'active') === 'disabled') {
      bad(403, 'Selected caregiver/parent account does not belong to this clinic.');
    }
    validParentId = pUser.id;
  }
  const r = run('INSERT INTO clients(name,dob,diagnosis,guardian,school,emergency,insurance,reinforcers,sensory,triggers,communication,crisis_plan,address,meeting_point,parent_id,clinic_id,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    b.name, b.dob || '', b.diagnosis || '', b.guardian || '', b.school || '', b.emergency || '', b.insurance || '', b.reinforcers || '', b.sensory || '', b.triggers || '', b.communication || '', b.crisis_plan || '', b.address || '', b.meeting_point || '', validParentId, uClinic, 'active');
  const newCid = Number(r.lastInsertRowid);
  if (PRODUCTION_MODE) {
    // HIPAA Minimum Necessary: Only assign RBTs explicitly specified in assigned_rbt_ids (never auto-assign entire clinic staff)
    const reqRbtIds = Array.isArray(b.assigned_rbt_ids) ? [...new Set(b.assigned_rbt_ids.map(Number).filter(Boolean))] : [];
    reqRbtIds.forEach((rid) => {
      const rbtUsr = get('SELECT id,role,clinic_id,status FROM users WHERE id=?', rid);
      if (!rbtUsr || rbtUsr.role !== 'RBT' || (Number(rbtUsr.clinic_id) || 1) !== uClinic || String(rbtUsr.status || 'active') === 'disabled') {
        bad(403, 'Cannot assign RBT from another clinic or inactive account.');
      }
      run('INSERT INTO assignments VALUES(?,?)', newCid, rid);
    });
    // Never fabricate placeholder 480/80 payer authorizations in production; only store explicit payer approvals
    if (Array.isArray(b.initial_authorizations)) {
      b.initial_authorizations.forEach((au) => {
        const code = String((au && au.code) || '').trim();
        const units = Number(au && au.authorized);
        if (code && Number.isFinite(units) && units > 0 && units <= 100000) {
          run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,0)', newCid, code, Math.round(units));
        }
      });
    }
  } else {
    // Non-production demo/test convenience: assign clinic RBTs and default demo authorizations
    const rbts = all('SELECT id,clinic_id FROM users WHERE role=\'RBT\'').filter((rbt) => (Number(rbt.clinic_id) || 1) === uClinic);
    rbts.forEach((rbt) => {
      if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', newCid, rbt.id)) {
        run('INSERT INTO assignments VALUES(?,?)', newCid, rbt.id);
      }
    });
    run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,0)', newCid, '97153', 480);
    run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,0)', newCid, '97155', 80);
  }
  logAudit(u, { clinic_id: uClinic, client_id: newCid, entity_type: 'client', entity_id: newCid, action: 'CREATE_CLIENT', phi_access: 1, details: `Created client profile #${newCid} (${b.name})` });
  return { id: newCid, clinic_id: uClinic, status: 'active' };
});
function hydrateStoryRecord(row) {
  const inputs = parse(row.inputs) || {};
  const content = parse(row.content) || { title: 'Social Story', sentences: [] };
  const readLogs = Array.isArray(parse(row.read_logs)) ? parse(row.read_logs) : [];
  const audit = G.auditSocialStory(content);
  const clinicReads = readLogs.filter((l) => l.reader_role !== 'PARENT').length;
  const homeReads = readLogs.filter((l) => l.reader_role === 'PARENT').length;
  const scored = readLogs.filter((l) => typeof l.comprehension_pct === 'number');
  const avgComp = scored.length ? Math.round(scored.reduce((a, b) => a + b.comprehension_pct, 0) / scored.length) : null;
  const latest = readLogs.length ? readLogs[readLogs.length - 1] : null;
  const story = { ...row };
  if (PRODUCTION_MODE) {
    delete story.token;
    delete story.access_pin;
    delete story.caregiver_access_key;
  }
  return {
    ...story,
    inputs,
    content: { ...content, audit },
    audit,
    read_logs: readLogs,
    readStats: {
      totalReads: readLogs.length,
      clinicReads,
      homeReads,
      avgComprehensionPct: avgComp,
      latestReceptivity: latest ? latest.receptivity : null,
      lastReadAt: latest ? latest.ts : null
    }
  };
}

// The clinic confirms legal access authority before assigning an invited caregiver account.
route('PUT', '/api/clients/:id/caregiver', (u, b, p) => {
  if (!PRODUCTION_MODE) bad(404, 'Caregiver access is managed in the clinical workspace.');
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  clientOr403(u, p.id);
  const client = get('SELECT id,clinic_id,parent_id FROM clients WHERE id=?', +p.id);
  if (!client) bad(404, 'Client not found');
  if (b.revoke === true) {
    run('UPDATE clients SET parent_id=NULL, caregiver_access_key=? WHERE id=?', '', client.id);
    logAudit(u, { clinic_id: client.clinic_id, client_id: client.id, entity_type: 'caregiver', entity_id: client.parent_id, action: 'REVOKE_CAREGIVER_ACCESS', phi_access: 1 });
    return { linked: false };
  }
  const email = String(b.email || '').trim().toLowerCase();
  if (!email || b.authority_verified !== true) bad(400, 'Confirm the invited caregiver’s authority before granting access.');
  const caregiver = get('SELECT id FROM users WHERE email=? AND clinic_id=? AND role=? AND status<>?', email, client.clinic_id, 'PARENT', 'disabled');
  if (!caregiver) bad(404, 'No caregiver account with that email has accepted an invitation from this clinic.');
  run('UPDATE clients SET parent_id=?, caregiver_access_key=? WHERE id=?', caregiver.id, crypto.randomUUID(), client.id);
  logAudit(u, { clinic_id: client.clinic_id, client_id: client.id, entity_type: 'caregiver', entity_id: caregiver.id, action: 'GRANT_CAREGIVER_ACCESS', phi_access: 1 });
  return { linked: true };
});

function caregiverCanReadStory(story, client) {
  if (story.status !== 'shared') return false;
  return !PRODUCTION_MODE || Boolean(client && client.caregiver_access_key &&
    client.caregiver_access_key === story.caregiver_access_key && Date.parse(story.expires_at) > Date.now());
}

route('GET', '/api/clients/:id', (u, b, p) => {
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id); if (!c) bad(404, 'Not found');
  const isParent = u.role === 'PARENT';
  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  let plans = all('SELECT * FROM plans WHERE client_id=?', c.id).map((x) => ({ ...x, data: parse(x.data) }));
  let storyRows = all('SELECT * FROM stories WHERE client_id=? ORDER BY id DESC', c.id);
  if (isParent) {
    plans = [];
    storyRows = storyRows.filter((story) => caregiverCanReadStory(story, c));
  }
  let stories = storyRows.map(hydrateStoryRecord);
  if (isParent && PRODUCTION_MODE) {
    stories = stories.map(({ id, status, content, expires_at }) => ({ id, status, content, expires_at }));
  }
  const auths = isParent ? [] : all('SELECT * FROM authorizations WHERE client_id=?', c.id);
  const rawAssigned = ['BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN', 'RBT'].includes(u.role)
    ? all('SELECT u.id,u.name,u.email,u.role,u.clinic_id FROM assignments a JOIN users u ON u.id=a.user_id WHERE a.client_id=?', c.id)
    : [];
  const compCfgClient = getComplianceConfig(Number(c.clinic_id) || 1);
  const assigned = rawAssigned.map((usr) => {
    const sp = getOrCreateStaffProfileRow(usr);
    const cp = computeStaffCompliance(sp, [], compCfgClient);
    return {
      id: usr.id,
      name: usr.name,
      role: usr.role,
      job_title: sp ? sp.job_title : usr.role,
      credential_type: sp ? sp.credential_type : usr.role,
      cert_expiration_date: sp ? sp.cert_expiration_date : '',
      compliance_status: cp.overall_status,
      compliance_label: cp.overall_label
    };
  });
  
  // ABC logs & analytics (unified clinical hub)
  const rawAbc = isParent ? [] : all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const abcSummary = buildAbcSummary(rawAbc);
  const supervisionLogs = isParent ? [] : all('SELECT s.*, u.name bcba, r.name rbt FROM supervision_logs s JOIN users u ON u.id=s.bcba_id JOIN users r ON r.id=s.rbt_id WHERE s.client_id=? ORDER BY s.id DESC', c.id);

  // Target Behavior Programs & Continuous/Interval Measurement Events
  const behaviorEvents = isParent ? [] : all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', c.id).map((ev) => enrichBehaviorEvent(ev));
  const behaviorPrograms = isParent ? [] : all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) =>
    enrichBehaviorProgram(bp, behaviorEvents, rawAbc)
  );
  const clientSessions = isParent ? [] : all('SELECT * FROM sessions WHERE client_id=?', c.id);
  const totalSessionMins = Math.max(60, clientSessions.reduce((acc, s) => acc + ((s.units || 4) * 15), 0));
  const behaviorSummary = isParent ? null : G.summarizeBehaviorEvents(behaviorEvents, totalSessionMins);
  const sessionEvents = isParent ? [] : all('SELECT * FROM session_events WHERE client_id=? ORDER BY id DESC', c.id).map((se) => enrichSessionEvent(se));

  // Task Analysis & Chaining Programs
  const taskAnalyses = isParent ? [] : all('SELECT * FROM task_analyses WHERE client_id=?', c.id).map((ta) => {
    const steps = parse(ta.steps_json) || [];
    const rawLogs = parse(ta.logs_json) || [];
    const history = rawLogs.map((l) => ({
      ...l,
      indepCount: l.indepCount ?? l.indepSteps ?? 0,
      indepPct: l.indepPct ?? l.pct ?? 0,
      pct: l.pct ?? l.indepPct ?? 0,
      results: l.results || (Array.isArray(l.stepResults) ? steps.map((s, idx) => ({ step: s, status: l.stepResults[idx] || 'I' })) : [])
    }));
    return {
      ...ta,
      steps,
      logs: history,
      history
    };
  });

  // Treatment Integrity (Fidelity) & Interobserver Agreement (IOA)
  const fidelityIoaLogs = isParent ? [] : all('SELECT * FROM fidelity_ioa_logs WHERE client_id=? ORDER BY id DESC', c.id).map((f) => {
    const data = parse(f.data_json) || {};
    return {
      ...f,
      ioa_method: f.ioa_method || data.ioaMethod || 'trial_by_trial',
      observer1_value: data.observer1_value ?? data.obs1 ?? '',
      observer2_value: data.observer2_value ?? data.obs2 ?? '',
      data
    };
  });

  // Immutable Clinical Audit Trail
  const auditLogs = isParent ? [] : all('SELECT * FROM audit_logs WHERE client_id=? ORDER BY id DESC', c.id).slice(0, 40);
  const billingSnapshot = isParent ? null : buildClientBillingSnapshot(c);

  // ABA Assessment Reference Records, Clinician-Entered Findings, Traceable Skill-Gap Suggestions & Smart Goal Drafts
  const clientAssessments = isParent ? [] : all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', c.id);
  const assessmentFindings = isParent ? [] : all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', c.id);
  const skillGapAnalysis = isParent ? null : G.organizeSkillGapsFromFindings(assessmentFindings, c.name, c.communication || 'Vocal / AAC');
  const smartGoalDrafts = isParent ? [] : all('SELECT * FROM smart_goal_drafts WHERE client_id=? ORDER BY id DESC', c.id).map((d) => ({
    ...d,
    data_fields: parse(d.data_fields_json) || [],
    sample_rows: parse(d.sample_rows_json) || [],
    clarity: parse(d.clarity_json) || {}
  }));

  const reportTemplate = isParent ? null : G.generateAssessmentReportTemplate({
    client: c,
    templateId: 'all',
    goals,
    assessments: clientAssessments,
    assessmentFindings,
    smartGoalDrafts,
    behaviorPrograms,
    behaviorEvents,
    abcLogs: rawAbc,
    auths
  });

  const topAbc = !isParent && rawAbc.length ? rawAbc[0] : null;
  const approvedBip = !isParent ? (plans.find((pl) => pl.status === 'approved') || plans[0] || null) : null;
  const applauseCount = stories.filter((st) => (st.content && st.content.story_intent === 'applause') || (st.inputs && st.inputs.story_intent === 'applause')).length;
  const storyContext = isParent ? null : {
    communication: c.communication || '',
    sensory: c.sensory || '',
    triggers: c.triggers || '',
    reinforcers: c.reinforcers || '',
    school: c.school || '',
    topAbcAntecedent: (topAbc && topAbc.antecedent) || c.triggers || '',
    topAbcFunction: (topAbc && topAbc.perceived_function) || (abcSummary && abcSummary.primaryFunction) || '',
    bipReplacement: (approvedBip && approvedBip.data && approvedBip.data.replacement) || '',
    applauseCount,
    totalCount: stories.length,
    applausePct: stories.length ? Math.round((applauseCount / stories.length) * 100) : 0
  };

  const todayPrefix = getLocalDate();
  const todaySessionsCount = isParent ? 0 : all('SELECT id, start, status FROM appointments WHERE client_id=?', c.id)
    .filter((a) => String(a.start || '').slice(0, 10) === todayPrefix && String(a.status || 'scheduled') !== 'cancelled').length;
  return {
    client: isParent ? { id: c.id, name: c.name } : c,
    caregiverLinked: Boolean(PRODUCTION_MODE && !isParent && c.caregiver_access_key && c.parent_id),
    todaySessionsCount,
    goals,
    goalsByDomain: summarizeGoalsByDomain(goals),
    plans,
    stories,
    storyContext,
    auths,
    assigned,
    abcLogs: rawAbc,
    abcSummary,
    supervisionLogs,
    behaviorPrograms,
    behaviorEvents,
    behaviorSummary,
    sessionEvents,
    taskAnalyses,
    fidelityIoaLogs,
    auditLogs,
    billingSnapshot,
    clientAssessments,
    assessmentFindings,
    skillGapAnalysis,
    smartGoalDrafts,
    reportTemplate,
    reauthReports: isParent ? [] : listSavedReauthReportsForClient(c.id).map((rep) => ({
      id: rep.id,
      client_id: rep.client_id,
      report_type: rep.report_type,
      title: rep.title,
      report_date: rep.report_date,
      period_start: rep.period_start,
      period_end: rep.period_end,
      next_review_date: rep.next_review_date,
      assessment_tool: rep.assessment_tool,
      status: rep.status,
      bcba_signed_by: rep.bcba_signed_by,
      bcba_signed_at: rep.bcba_signed_at,
      submitted_at: rep.submitted_at,
      version: rep.version,
      metrics: rep.data && rep.data.metricsSnapshot ? rep.data.metricsSnapshot : null,
      recommendedHours: rep.data && rep.data.recommendedHours ? rep.data.recommendedHours : null
    }))
  };
});
route('GET', '/api/clients/:id/billing-snapshot', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  return buildClientBillingSnapshot(c);
});
route('GET', '/api/clients/:id/fba-report', (u, b, p) => {
  need(u, 'BCBA', 'RBT');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const rawAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const abcSummary = buildAbcSummary(rawAbc);
  const plans = all('SELECT * FROM plans WHERE client_id=?', c.id).map((x) => ({ ...x, data: parse(x.data) }));
  return G.generateFbaReport({ client: c, abcLogs: rawAbc, abcSummary, plans });
});
function hydrateReauthReportRow(row) {
  if (!row) return null;
  const data = parse(row.data_json) || {};
  return {
    id: Number(row.id),
    client_id: Number(row.client_id),
    clinic_id: Number(row.clinic_id) || 1,
    report_type: row.report_type || 'reassessment_update',
    title: row.title || (data.header && data.header.documentTitle) || 'Reassessment & Treatment Plan Update',
    report_date: row.report_date || (data.header && data.header.reportDate) || '',
    period_start: row.period_start || (data.header && data.header.periodStart) || '',
    period_end: row.period_end || (data.header && data.header.periodEnd) || '',
    next_review_date: row.next_review_date || (data.header && data.header.nextReviewDate) || '',
    assessment_tool: row.assessment_tool || (data.assessment && data.assessment.tool) || 'ABLLS-R',
    status: row.status || 'draft',
    bcba_signed_by: row.bcba_signed_by || '',
    bcba_signed_at: row.bcba_signed_at || '',
    submitted_at: row.submitted_at || '',
    created_by: row.created_by || '',
    created_at: row.created_at || '',
    updated_at: row.updated_at || '',
    version: Number(row.version) || 1,
    data
  };
}

function listSavedReauthReportsForClient(clientId) {
  const rows = all('SELECT * FROM reauth_reports WHERE client_id=? ORDER BY id DESC', Number(clientId))
    .map(hydrateReauthReportRow)
    .sort((a, b) => {
      const dc = String(b.report_date || '').localeCompare(String(a.report_date || ''));
      return dc !== 0 ? dc : (b.id - a.id);
    });
  // Compute longitudinal deltas comparing each report against the chronologically previous report
  return rows.map((rep, idx) => {
    const prior = rows[idx + 1] || null;
    const curMetrics = (rep.data && rep.data.metricsSnapshot) || {};
    const prevMetrics = (prior && prior.data && prior.data.metricsSnapshot) || null;
    const curHrs = (rep.data && rep.data.recommendedHours) || {};
    const prevHrs = (prior && prior.data && prior.data.recommendedHours) || null;
    const deltaFromPrior = prevMetrics ? {
      priorReportId: prior.id,
      priorReportDate: prior.report_date,
      abllsDelta: (Number(curMetrics.abllsTotalMastered) || 0) - (Number(prevMetrics.abllsTotalMastered) || 0),
      masteredDelta: (Number(curMetrics.masteredCount) || 0) - (Number(prevMetrics.masteredCount) || 0),
      rbtHoursDelta: (Number(curHrs.rbtHoursPerWeek) || 0) - (Number((prevHrs && prevHrs.rbtHoursPerWeek) || 0)),
      bcbaHoursDelta: (Number(curHrs.bcbaHoursPerMonth) || 0) - (Number((prevHrs && prevHrs.bcbaHoursPerMonth) || 0))
    } : null;
    return { ...rep, deltaFromPrior };
  });
}

function generateLiveReassessmentForClient(c, providerUser, options = {}, priorReports = null) {
  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const abcLogs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const auths = all('SELECT * FROM authorizations WHERE client_id=?', c.id);
  const assessments = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', c.id);
  const assessmentFindings = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) => enrichBehaviorProgram(bp, behaviorEvents, abcLogs));
  const plans = all('SELECT * FROM plans WHERE client_id=?', c.id).map((x) => ({ ...x, data: parse(x.data) }));
  const assignedIds = all('SELECT user_id FROM assignments WHERE client_id=?', c.id).map((x) => Number(x.user_id));
  const rbtNames = all('SELECT id,name,role FROM users')
    .filter((usr) => usr.role === 'RBT' && assignedIds.includes(Number(usr.id)))
    .map((usr) => usr.name);
  const monthPrefix = getLocalDate().slice(0, 7);
  const rbtUserIds = new Set(all('SELECT id FROM users WHERE role=\'RBT\'').map((x) => x.id));
  const rbtSessions = all('SELECT * FROM sessions WHERE start LIKE ?', monthPrefix + '%').filter((s) => rbtUserIds.has(s.user_id) && Number(s.client_id) === Number(c.id));
  const rbtDirectMinutes = rbtSessions.reduce((sum, s) => sum + (s.units ? s.units * 15 : 0), 0);
  const supLogs = all('SELECT * FROM supervision_logs WHERE client_id=? AND ts LIKE ?', c.id, monthPrefix + '%');
  const supMinutes = supLogs.reduce((sum, s) => sum + (s.minutes || 0), 0);
  const supPct = rbtDirectMinutes > 0 ? Math.round((supMinutes / rbtDirectMinutes) * 100) : 0;
  const supervision = { rbtDirectMinutes, supMinutes, supPct, compliant: supPct >= 5 };
  const priors = Array.isArray(priorReports) ? priorReports : listSavedReauthReportsForClient(c.id);
  return G.buildReassessmentDocument({
    client: c,
    goals,
    behaviorPrograms,
    behaviorEvents,
    abcLogs,
    plans,
    auths,
    supervision,
    assessments,
    assessmentFindings,
    priorReports: priors,
    providerUser,
    rbtNames,
    options
  });
}

route('GET', '/api/clients/:id/goal-summary', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const q = (ctx && ctx.query) || {};
  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const goalIds = new Set(goals.map((g) => Number(g.id)));
  const trials = all('SELECT * FROM trials ORDER BY id ASC').filter((t) => goalIds.has(Number(t.goal_id)));
  const sessions = all('SELECT * FROM sessions WHERE client_id=? ORDER BY id ASC', c.id);
  const abcLogs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id ASC', c.id);
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id ASC', c.id);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) => enrichBehaviorProgram(bp, behaviorEvents, abcLogs));
  const fidelityIoaLogs = all('SELECT * FROM fidelity_ioa_logs WHERE client_id=? ORDER BY id DESC', c.id);

  const summary = G.buildClientGoalSummaryAndBriefing({
    client: c,
    goals,
    trials,
    sessions,
    behaviorPrograms,
    behaviorEvents,
    abcLogs,
    fidelityIoaLogs,
    startDate: q.start || '',
    endDate: q.end || '',
    scenario: q.scenario || 'live'
  });

  logAudit(u, {
    client_id: c.id,
    entity_type: 'goal_summary',
    action: 'PHI_READ',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `${u.role} generated Goal Summary & Expectations Briefing (${summary.period.startDate} to ${summary.period.endDate}, scenario: ${summary.expectationsBriefing.scenarioUsed})`
  });

  return summary;
});

route('POST', '/api/clients/:id/goal-summary/apply-to-reauth', (u, b, p, ctx) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');

  const startDate = String((b && b.startDate) || '');
  const endDate = String((b && b.endDate) || '');
  const scenario = String((b && b.scenario) || 'live');
  const targetReportId = Number(b && b.reportId) || 0;

  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const goalIds = new Set(goals.map((g) => Number(g.id)));
  const trials = all('SELECT * FROM trials ORDER BY id ASC').filter((t) => goalIds.has(Number(t.goal_id)));
  const sessions = all('SELECT * FROM sessions WHERE client_id=? ORDER BY id ASC', c.id);
  const abcLogs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id ASC', c.id);
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id ASC', c.id);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) => enrichBehaviorProgram(bp, behaviorEvents, abcLogs));
  const fidelityIoaLogs = all('SELECT * FROM fidelity_ioa_logs WHERE client_id=? ORDER BY id DESC', c.id);

  const summary = G.buildClientGoalSummaryAndBriefing({
    client: c,
    goals,
    trials,
    sessions,
    behaviorPrograms,
    behaviorEvents,
    abcLogs,
    fidelityIoaLogs,
    startDate,
    endDate,
    scenario
  });

  // Find editable draft target or create a fresh saved draft automatically
  let draftRow = targetReportId ? get('SELECT * FROM reauth_reports WHERE id=?', targetReportId) : null;
  if (draftRow && (Number(draftRow.client_id) !== Number(c.id) || draftRow.status !== 'draft')) {
    draftRow = null;
  }
  let createdNewDraft = false;
  let nextData;
  const nowIso = new Date().toISOString();
  const reportDate = summary.period.endDate || getLocalDate();

  if (draftRow) {
    nextData = parse(draftRow.data_json) || {};
  } else {
    createdNewDraft = true;
    nextData = generateLiveReassessmentForClient(c, u, {
      reportDate,
      periodStart: summary.period.startDate,
      periodEnd: summary.period.endDate
    });
  }

  // Merge time-period Goal Summary graphs (with averageLine!), progress narratives, and status options into draft goals
  const bySkillName = new Map(summary.items.map((it) => [String(it.targetSkill || '').toLowerCase(), it]));
  const applyToList = (arr) => (Array.isArray(arr) ? arr : []).map((g) => {
    const m = bySkillName.get(String(g.targetSkill || '').toLowerCase());
    if (!m) return g;
    const updated = { ...g };
    if (m.graph && Array.isArray(m.graph.points) && m.graph.points.length) {
      updated.graph = m.graph;
    }
    if (m.summaryNarrative) {
      updated.currentProgress = `${m.summaryNarrative}${m.adjustmentPlan && m.adjustmentPlan.needsAdjustment ? ` Expectation Adjustment: ${m.adjustmentPlan.adjustedExpectation}` : ''}`;
    }
    if (m.recommendedPayerCheckbox && updated.statusOption !== 'mastered') {
      updated.statusOption = m.recommendedPayerCheckbox;
    }
    return updated;
  });

  nextData.masteredObjectives = applyToList(nextData.masteredObjectives);
  nextData.currentGoals = applyToList(nextData.currentGoals);
  nextData.header = {
    ...(nextData.header || {}),
    periodStart: summary.period.startDate,
    periodEnd: summary.period.endDate
  };
  if (summary.expectationsBriefing && summary.expectationsBriefing.payerJustification) {
    nextData.summaryRecommendations = {
      ...(nextData.summaryRecommendations || {}),
      additionalObjectivesText: `Expectations & Progress Review (${summary.period.startDate} to ${summary.period.endDate}): ${summary.expectationsBriefing.payerJustification}`
    };
  }
  nextData.goalSummarySnapshot = {
    period: summary.period,
    kpis: summary.kpis,
    scenario: summary.expectationsBriefing.scenarioUsed,
    headline: summary.expectationsBriefing.headline,
    appliedAt: nowIso
  };

  let savedReport;
  if (draftRow) {
    const nextVer = (Number(draftRow.version) || 1) + 1;
    run(
      'UPDATE reauth_reports SET period_start=?, period_end=?, updated_at=?, version=?, data_json=? WHERE id=?',
      summary.period.startDate, summary.period.endDate, nowIso, nextVer, JSON.stringify(nextData), draftRow.id
    );
    savedReport = hydrateReauthReportRow(get('SELECT * FROM reauth_reports WHERE id=?', draftRow.id));
  } else {
    const existing = listSavedReauthReportsForClient(c.id);
    const title = `Progress Report & Reassessment Update (${summary.period.startDate} to ${summary.period.endDate})`;
    const ins = run(
      'INSERT INTO reauth_reports(client_id,clinic_id,report_type,title,report_date,period_start,period_end,next_review_date,assessment_tool,status,bcba_signed_by,bcba_signed_at,submitted_at,created_by,created_at,updated_at,version,data_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      c.id, Number(c.clinic_id) || 1, 'reassessment_update', title, reportDate,
      summary.period.startDate, summary.period.endDate, (nextData.header && nextData.header.nextReviewDate) || '',
      (nextData.assessment && nextData.assessment.tool) || 'ABLLS-R', 'draft', '', '', '', u.name, nowIso, nowIso, existing.length + 1, JSON.stringify(nextData)
    );
    savedReport = hydrateReauthReportRow(get('SELECT * FROM reauth_reports WHERE id=?', Number(ins.lastInsertRowid)));
  }

  logAudit(u, {
    client_id: c.id,
    entity_type: 'reauth_report',
    entity_id: savedReport.id,
    action: 'APPLY_GOAL_SUMMARY_TO_REAUTH',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Applied Goal Summary (${summary.period.startDate} to ${summary.period.endDate}) & Expectations Adjustment Briefing to draft #${savedReport.id}`
  });

  return {
    ok: true,
    createdNewDraft,
    report: savedReport,
    reports: listSavedReauthReportsForClient(c.id)
  };
});

route('GET', '/api/clients/:id/reauth-reports', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const reports = listSavedReauthReportsForClient(c.id);
  logAudit(u, {
    client_id: c.id,
    entity_type: 'reauth_report',
    action: 'PHI_READ',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `${u.role} viewed documented reassessment history (${reports.length} report(s)) for client #${c.id}`
  });
  return {
    client_id: c.id,
    client_name: c.name,
    abllsDomains: G.ABLLS_DOMAINS,
    reports
  };
});

route('POST', '/api/clients/:id/reauth-reports', (u, b, p, ctx) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const existing = listSavedReauthReportsForClient(c.id);
  const todayIso = getLocalDate();
  const reportDate = String((b && b.report_date) || todayIso).slice(0, 10);
  const reportType = ['progress_report', 'reassessment_update', 'initial_treatment_plan'].includes(String((b && b.report_type) || ''))
    ? String(b.report_type)
    : 'reassessment_update';
  const cloneFromId = Number(b && b.clone_from_id) || 0;
  let priorReportsForGen = existing;
  let baseData;

  if (cloneFromId) {
    const srcRow = get('SELECT * FROM reauth_reports WHERE id=?', cloneFromId);
    if (!srcRow || Number(srcRow.client_id) !== Number(c.id)) bad(404, 'Source reassessment report not found for this client');
    const hydratedSrc = hydrateReauthReportRow(srcRow);
    priorReportsForGen = [hydratedSrc, ...existing.filter((x) => x.id !== hydratedSrc.id)];
    baseData = generateLiveReassessmentForClient(c, u, {
      reportDate,
      periodStart: String((b && b.period_start) || hydratedSrc.report_date || ''),
      periodEnd: String((b && b.period_end) || reportDate),
      nextReviewDate: String((b && b.next_review_date) || ''),
      assessmentTool: String((b && b.assessment_tool) || hydratedSrc.assessment_tool || 'ABLLS-R'),
      gender: (hydratedSrc.data && hydratedSrc.data.header && hydratedSrc.data.header.gender) || 'Not specified',
      language: (hydratedSrc.data && hydratedSrc.data.header && hydratedSrc.data.header.language) || 'English',
      referringProvider: (hydratedSrc.data && hydratedSrc.data.header && hydratedSrc.data.header.referringProvider) || '',
      rbtHoursPerWeek: hydratedSrc.data && hydratedSrc.data.recommendedHours && hydratedSrc.data.recommendedHours.rbtHoursPerWeek,
      bcbaHoursPerMonth: hydratedSrc.data && hydratedSrc.data.recommendedHours && hydratedSrc.data.recommendedHours.bcbaHoursPerMonth,
      parentSessionsPerMonth: hydratedSrc.data && hydratedSrc.data.recommendedHours && hydratedSrc.data.recommendedHours.parentSessionsPerMonth
    }, priorReportsForGen);
    // Carry forward caregiver preferences & custom goals from cloned report if desired
    if (hydratedSrc.data && hydratedSrc.data.identifiedPreferences) {
      baseData.identifiedPreferences = { ...baseData.identifiedPreferences, ...hydratedSrc.data.identifiedPreferences };
    }
  } else {
    baseData = generateLiveReassessmentForClient(c, u, {
      reportDate,
      periodStart: String((b && b.period_start) || ''),
      periodEnd: String((b && b.period_end) || reportDate),
      nextReviewDate: String((b && b.next_review_date) || ''),
      assessmentTool: String((b && b.assessment_tool) || 'ABLLS-R'),
      gender: String((b && b.gender) || ''),
      language: String((b && b.language) || 'English'),
      referringProvider: String((b && b.referring_provider) || ''),
      rbtHoursPerWeek: Number(b && b.rbt_hours_per_week) || undefined,
      bcbaHoursPerMonth: Number(b && b.bcba_hours_per_month) || undefined,
      parentSessionsPerMonth: Number(b && b.parent_sessions_per_month) || undefined
    }, priorReportsForGen);
  }

  if (b && b.data && typeof b.data === 'object') {
    baseData = { ...baseData, ...b.data };
  }

  const title = String((b && b.title) || (reportType === 'progress_report'
    ? `Progress Report (${reportDate})`
    : `ABA Services Reassessment & Treatment Plan Update (${reportDate})`)).slice(0, 180);
  const periodStart = String((baseData.header && baseData.header.periodStart) || (b && b.period_start) || reportDate);
  const periodEnd = String((baseData.header && baseData.header.periodEnd) || (b && b.period_end) || reportDate);
  const nextReview = String((baseData.header && baseData.header.nextReviewDate) || (b && b.next_review_date) || '');
  const tool = String((baseData.assessment && baseData.assessment.tool) || (b && b.assessment_tool) || 'ABLLS-R');
  const nowIso = new Date().toISOString();
  const nextVer = existing.length + 1;

  // Clinical Guardrail: Always created as `draft` requiring BCBA review & signature before submission
  const ins = run(
    'INSERT INTO reauth_reports(client_id,clinic_id,report_type,title,report_date,period_start,period_end,next_review_date,assessment_tool,status,bcba_signed_by,bcba_signed_at,submitted_at,created_by,created_at,updated_at,version,data_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    c.id, Number(c.clinic_id) || 1, reportType, title, reportDate, periodStart, periodEnd, nextReview,
    tool, 'draft', '', '', '', u.name, nowIso, nowIso, nextVer, JSON.stringify(baseData)
  );
  const created = hydrateReauthReportRow(get('SELECT * FROM reauth_reports WHERE id=?', Number(ins.lastInsertRowid)));
  logAudit(u, {
    client_id: c.id,
    entity_type: 'reauth_report',
    entity_id: created.id,
    action: 'CREATE_REAUTH_REPORT',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Created ${reportType} draft #${created.id} (${tool}, ${reportDate}) for client #${c.id}`
  });
  return { ok: true, report: created, reports: listSavedReauthReportsForClient(c.id) };
});

route('GET', '/api/reauth-reports/:id', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const row = get('SELECT * FROM reauth_reports WHERE id=?', +p.id);
  if (!row) bad(404, 'Reassessment report not found');
  clientOr403(u, row.client_id);
  logAudit(u, {
    client_id: row.client_id,
    entity_type: 'reauth_report',
    entity_id: row.id,
    action: 'PHI_READ',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `${u.role} opened saved reassessment report #${row.id}`
  });
  return { report: hydrateReauthReportRow(row), abllsDomains: G.ABLLS_DOMAINS };
});

route('PUT', '/api/reauth-reports/:id', (u, b, p, ctx) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const row = get('SELECT * FROM reauth_reports WHERE id=?', +p.id);
  if (!row) bad(404, 'Reassessment report not found');
  clientOr403(u, row.client_id);
  if (row.status === 'signed' || row.status === 'submitted') {
    bad(409, 'Signed reassessment reports are locked in the documented history. Clone it to create a new revision draft.');
  }
  const curData = parse(row.data_json) || {};
  const nextData = (b && b.data && typeof b.data === 'object') ? { ...curData, ...b.data } : curData;

  // Recompute authoritative metricsSnapshot from the updated goals & ABLLS-R periods
  if (nextData.recommendedHours) {
    const rh = nextData.recommendedHours;
    rh.bcbaHoursPerMonth = Math.max(0, Number(rh.bcbaHoursPerMonth) || 0);
    rh.bcbaUnitsPerMonth = Number(rh.bcbaUnitsPerMonth) || rh.bcbaHoursPerMonth * 4;
    rh.rbtHoursPerWeek = Math.max(0, Number(rh.rbtHoursPerWeek) || 0);
    rh.rbtUnitsPerWeek = Number(rh.rbtUnitsPerWeek) || rh.rbtHoursPerWeek * 4;
    rh.parentSessionsPerMonth = Math.max(0, Number(rh.parentSessionsPerMonth) || 0);
    rh.parentUnitsPerMonth = Number(rh.parentUnitsPerMonth) || rh.parentSessionsPerMonth * 4;
  }
  const periods = (nextData.assessment && Array.isArray(nextData.assessment.trackingPeriods)) ? nextData.assessment.trackingPeriods : [];
  const sumP = (sc) => Object.values(sc || {}).reduce((a, v) => a + Math.max(0, Number(v) || 0), 0);
  const latestTotal = periods.length ? sumP(periods[periods.length - 1].scores) : 0;
  const priorTotal = periods.length >= 2 ? sumP(periods[periods.length - 2].scores) : 0;
  const mList = Array.isArray(nextData.masteredObjectives) ? nextData.masteredObjectives : [];
  const cList = Array.isArray(nextData.currentGoals) ? nextData.currentGoals : [];
  nextData.metricsSnapshot = {
    ...(nextData.metricsSnapshot || {}),
    masteredCount: mList.length + cList.filter((g) => g.statusOption === 'mastered').length,
    activeCount: cList.filter((g) => g.statusOption !== 'discontinue' && g.statusOption !== 'mastered').length,
    newCount: cList.filter((g) => g.statusOption === 'new').length,
    discontinuedCount: cList.filter((g) => g.statusOption === 'discontinue').length,
    abllsTotalMastered: latestTotal,
    abllsGainSincePrior: Math.max(0, latestTotal - priorTotal)
  };

  const title = String((b && b.title) || row.title).slice(0, 180);
  const reportDate = String((b && b.report_date) || (nextData.header && nextData.header.reportDate) || row.report_date).slice(0, 10);
  const periodStart = String((b && b.period_start) || (nextData.header && nextData.header.periodStart) || row.period_start).slice(0, 10);
  const periodEnd = String((b && b.period_end) || (nextData.header && nextData.header.periodEnd) || row.period_end).slice(0, 10);
  const nextReview = String((b && b.next_review_date) || (nextData.header && nextData.header.nextReviewDate) || row.next_review_date).slice(0, 10);
  const tool = String((b && b.assessment_tool) || (nextData.assessment && nextData.assessment.tool) || row.assessment_tool);
  const nowIso = new Date().toISOString();
  const nextVer = (Number(row.version) || 1) + 1;

  run(
    'UPDATE reauth_reports SET title=?, report_date=?, period_start=?, period_end=?, next_review_date=?, assessment_tool=?, updated_at=?, version=?, data_json=? WHERE id=?',
    title, reportDate, periodStart, periodEnd, nextReview, tool, nowIso, nextVer, JSON.stringify(nextData), row.id
  );
  const updated = hydrateReauthReportRow(get('SELECT * FROM reauth_reports WHERE id=?', row.id));
  logAudit(u, {
    client_id: row.client_id,
    entity_type: 'reauth_report',
    entity_id: row.id,
    action: 'UPDATE_REAUTH_REPORT',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Updated reassessment draft #${row.id} (v${nextVer})`
  });
  return { ok: true, report: updated, reports: listSavedReauthReportsForClient(row.client_id) };
});

route('POST', '/api/reauth-reports/:id/sign', (u, b, p, ctx) => {
  // Clinical Guardrail: Only BCBA / Owner / Super-Admin can clinically approve & lock a reassessment report
  need(u, 'BCBA', 'OWNER', 'SUPER_ADMIN');
  const row = get('SELECT * FROM reauth_reports WHERE id=?', +p.id);
  if (!row) bad(404, 'Reassessment report not found');
  clientOr403(u, row.client_id);
  const nowIso = new Date().toISOString();
  const todayIso = getLocalDate();
  const curData = parse(row.data_json) || {};
  curData.consent = {
    ...(curData.consent || {}),
    bcbaName: u.name,
    bcbaDate: todayIso
  };
  run(
    'UPDATE reauth_reports SET status=?, bcba_signed_by=?, bcba_signed_at=?, updated_at=?, data_json=? WHERE id=?',
    'signed', u.name, nowIso, nowIso, JSON.stringify(curData), row.id
  );
  const signed = hydrateReauthReportRow(get('SELECT * FROM reauth_reports WHERE id=?', row.id));
  logAudit(u, {
    client_id: row.client_id,
    entity_type: 'reauth_report',
    entity_id: row.id,
    action: 'SIGN_REAUTH_REPORT',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `BCBA ${u.name} clinically approved & signed reassessment report #${row.id}`
  });
  return { ok: true, report: signed, reports: listSavedReauthReportsForClient(row.client_id) };
});

route('POST', '/api/reauth-reports/:id/submit', (u, b, p, ctx) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const row = get('SELECT * FROM reauth_reports WHERE id=?', +p.id);
  if (!row) bad(404, 'Reassessment report not found');
  clientOr403(u, row.client_id);
  if (row.status !== 'signed' && row.status !== 'submitted') {
    bad(400, 'BCBA clinical review and signature are required before submitting a reassessment report to the payer.');
  }
  const nowIso = new Date().toISOString();
  run('UPDATE reauth_reports SET status=?, submitted_at=?, updated_at=? WHERE id=?', 'submitted', nowIso, nowIso, row.id);
  const sub = hydrateReauthReportRow(get('SELECT * FROM reauth_reports WHERE id=?', row.id));
  logAudit(u, {
    client_id: row.client_id,
    entity_type: 'reauth_report',
    entity_id: row.id,
    action: 'SUBMIT_REAUTH_REPORT',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Marked reassessment report #${row.id} as submitted to payer`
  });
  return { ok: true, report: sub, reports: listSavedReauthReportsForClient(row.client_id) };
});

route('DELETE', '/api/reauth-reports/:id', (u, b, p, ctx) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  const row = get('SELECT * FROM reauth_reports WHERE id=?', +p.id);
  if (!row) bad(404, 'Reassessment report not found');
  clientOr403(u, row.client_id);
  if (row.status === 'signed' || row.status === 'submitted') {
    bad(409, 'Signed and submitted reassessment reports are permanent clinical records and cannot be deleted.');
  }
  run('DELETE FROM reauth_reports WHERE id=?', row.id);
  logAudit(u, {
    client_id: row.client_id,
    entity_type: 'reauth_report',
    entity_id: row.id,
    action: 'DELETE_REAUTH_REPORT',
    phi_access: 1,
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `Deleted draft reassessment report #${row.id}`
  });
  return { ok: true, deletedId: row.id, reports: listSavedReauthReportsForClient(row.client_id) };
});

route('GET', '/api/clients/:id/reauth-report', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const abcLogs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const auths = all('SELECT * FROM authorizations WHERE client_id=?', c.id);
  const assessments = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', c.id);
  const assessmentFindings = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', c.id);
  const smartGoalDrafts = all('SELECT * FROM smart_goal_drafts WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) => enrichBehaviorProgram(bp, behaviorEvents, abcLogs));
  const monthPrefix = getLocalDate().slice(0, 7);
  const rbtUserIds = new Set(all('SELECT id FROM users WHERE role=\'RBT\'').map((x) => x.id));
  const rbtSessions = all('SELECT * FROM sessions WHERE start LIKE ?', monthPrefix + '%').filter((s) => rbtUserIds.has(s.user_id));
  const rbtDirectMinutes = rbtSessions.reduce((sum, s) => sum + (s.units ? s.units * 15 : 0), 0);
  const supLogs = all('SELECT * FROM supervision_logs WHERE ts LIKE ?', monthPrefix + '%');
  const supMinutes = supLogs.reduce((sum, s) => sum + (s.minutes || 0), 0);
  const supPct = rbtDirectMinutes > 0 ? Math.round((supMinutes / rbtDirectMinutes) * 100) : 0;
  const supervision = { rbtDirectMinutes, supMinutes, supPct, compliant: supPct >= 5 };

  const baseReport = G.generateReauthReport({ client: c, goals, abcLogs, auths, supervision, assessments, assessmentFindings, behaviorPrograms });
  const reportTemplate = G.generateAssessmentReportTemplate({
    client: c,
    templateId: 'all',
    goals,
    assessments,
    assessmentFindings,
    smartGoalDrafts,
    behaviorPrograms,
    behaviorEvents,
    abcLogs,
    auths,
    supervision
  });
  const savedReports = listSavedReauthReportsForClient(c.id);
  return { ...baseReport, reportTemplate, savedReports, abllsDomains: G.ABLLS_DOMAINS };
});

route('GET', '/api/clients/:id/progress-report-template', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const templateId = (ctx && ctx.query && ctx.query.template) || 'all';
  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const abcLogs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const auths = all('SELECT * FROM authorizations WHERE client_id=?', c.id);
  const assessments = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', c.id);
  const assessmentFindings = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', c.id);
  const smartGoalDrafts = all('SELECT * FROM smart_goal_drafts WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) => enrichBehaviorProgram(bp, behaviorEvents, abcLogs));
  return G.generateAssessmentReportTemplate({
    client: c,
    templateId,
    goals,
    assessments,
    assessmentFindings,
    smartGoalDrafts,
    behaviorPrograms,
    behaviorEvents,
    abcLogs,
    auths
  });
});

route('POST', '/api/clients/:id/progress-report-template/populate', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const templateId = String(b.template_id || b.templateId || 'vbmapp').toLowerCase();
  const tmpl = G.ASSESSMENT_DOMAIN_TEMPLATES[templateId] || G.ASSESSMENT_DOMAIN_TEMPLATES.vbmapp;
  const targetDomain = b.domain ? String(b.domain).trim() : null;
  const targetDomainCode = b.domainCode ? String(b.domainCode).trim().toLowerCase() : null;
  const nowIso = new Date().toISOString();
  const todayDate = getLocalDate();

  // Ensure a client_assessment record exists for this instrument
  let ca = all('SELECT * FROM client_assessments WHERE client_id=?', c.id).find(
    (a) => String(a.assessment_ref_id || '').toLowerCase() === tmpl.id || String(a.assessment_name || '').toLowerCase().includes(tmpl.name.toLowerCase().split(' ')[0])
  );
  if (!ca) {
    const caId = Number(run(
      'INSERT INTO client_assessments(client_id,assessment_ref_id,assessment_name,edition,assessor_name,assessor_role,assessment_date,report_date,status,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
      c.id, tmpl.id, tmpl.name, 'Domain Report Template', u.name, u.role, todayDate, todayDate, 'In Review (Clinician Populated)',
      `Auto-populated domain template for ${tmpl.fullName} — awaiting BCBA verification and approval.`, nowIso
    ).lastInsertRowid);
    ca = get('SELECT * FROM client_assessments WHERE id=?', caId);
  }

  const existingFindings = all('SELECT * FROM assessment_findings WHERE client_id=?', c.id);
  const domainsToPopulate = targetDomain
    ? tmpl.domains.filter((d) => d.domain === targetDomain)
    : targetDomainCode
      ? tmpl.domains.filter((d, idx) => String(d.domain || `dom_${idx}`).toLowerCase().replace(/[^a-z0-9]+/g, '_') === targetDomainCode)
      : tmpl.domains;

  let addedFindings = 0;
  let addedDrafts = 0;

  domainsToPopulate.forEach((td) => {
    const alreadyExists = existingFindings.some(
      (ef) => String(ef.domain || '').toLowerCase() === td.domain.toLowerCase() &&
              String(ef.assessment_name || '').toLowerCase().includes(tmpl.name.toLowerCase().split(' ')[0])
    );
    if (alreadyExists && !targetDomain && !targetDomainCode) return;

    const findingText = b.finding_text || td.defaultFindingPrompt;
    const resultVal = b.result_value || td.defaultResult;
    const fRes = run(
      'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      c.id, ca.id, tmpl.name, td.domain, findingText, resultVal,
      'Clinician-Selected Assessment Domain Template', 'Clinic / School / Home',
      'Baseline repertoire documented', 'Target measurable skill acquisition / behavior reduction', '',
      'priority_goal', `${u.name} (${u.role})`, nowIso
    );
    const fid = Number(fRes.lastInsertRowid);
    addedFindings++;

    const sampleGoalText = (b.goal_text || td.sampleGoal).replace(/\{client\}/g, c.name);
    const analysis = G.analyzeSmartGoal({
      rawGoalText: sampleGoalText,
      goalType: td.goalType,
      domain: td.domain,
      clientName: c.name,
      communicationModality: c.communication || 'Vocal / AAC / PECS',
      findingId: fid,
      findingText
    });

    run(
      'INSERT INTO smart_goal_drafts(client_id,finding_id,goal_type,raw_goal_text,refined_goal_text,domain,operational_definition,onset_criteria,offset_criteria,episode_rule,examples,non_examples,exclusions,primary_measurement,secondary_measurement,measurement_rationale,data_fields_json,sample_rows_json,clarity_json,baseline_data,mastery_criteria,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      c.id,
      fid,
      analysis.goalType,
      sampleGoalText,
      analysis.clarityCheck.refinedGoalText,
      td.domain,
      analysis.operationalDefinition.summary,
      analysis.operationalDefinition.onsetCriteria,
      analysis.operationalDefinition.offsetCriteria,
      analysis.operationalDefinition.episodeRule,
      (analysis.operationalDefinition.examples || []).join('; '),
      (analysis.operationalDefinition.nonExamples || []).join('; '),
      (analysis.operationalDefinition.exclusions || []).join('; '),
      analysis.measurementPlan.primaryMeasurement,
      analysis.measurementPlan.secondaryMeasurement || '',
      analysis.measurementPlan.rationale,
      JSON.stringify(analysis.dataCollectionPlan.dataFields),
      JSON.stringify(analysis.dataCollectionPlan.sampleRows),
      JSON.stringify(analysis.clarityCheck),
      analysis.masteryRecommendation.suggestedBaseline,
      analysis.masteryRecommendation.suggestedCriterion,
      'draft',
      `${u.name} (${u.role})`,
      nowIso
    );
    addedDrafts++;
  });

  logAudit(u, {
    client_id: c.id,
    entity_type: 'progress_report_template',
    entity_id: ca.id,
    action: 'POPULATE_ASSESSMENT_DOMAINS',
    details: `Auto-populated ${addedFindings} domain finding(s) and ${addedDrafts} Smart Goal draft(s) from ${tmpl.name} template`
  });

  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const abcLogs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const auths = all('SELECT * FROM authorizations WHERE client_id=?', c.id);
  const assessments = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', c.id);
  const assessmentFindings = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', c.id);
  const smartGoalDrafts = all('SELECT * FROM smart_goal_drafts WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', c.id);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', c.id).map((bp) => enrichBehaviorProgram(bp, behaviorEvents, abcLogs));

  return {
    ok: true,
    populatedCount: addedFindings,
    addedFindings,
    addedDrafts,
    templateId: tmpl.id,
    templateName: tmpl.name,
    reportTemplate: G.generateAssessmentReportTemplate({
      client: c,
      templateId: tmpl.id,
      goals,
      assessments,
      assessmentFindings,
      smartGoalDrafts,
      behaviorPrograms,
      behaviorEvents,
      abcLogs,
      auths
    })
  };
});
route('POST', '/api/clients/reindex', (u, _b, _p, ctx) => {
  if (PRODUCTION_MODE || DB_ENGINE === 'postgres') bad(403, 'Client reindexing is disabled for clinical databases');
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  if (PRODUCTION_MODE || DB_ENGINE === 'postgres') {
    bad(403, 'Client ID re-indexing is disabled in HIPAA production mode to preserve immutable audit logs and external payer references.');
  }
  const uClinic = getUserClinicId(u);
  const existingClients = all('SELECT * FROM clients ORDER BY id ASC')
    .filter((c) => u.role === 'SUPER_ADMIN' || (Number(c.clinic_id) || 1) === uClinic);
  const mapping = [];
  // NOTE: audit_logs is intentionally excluded so append-only HIPAA audit trails are never mutated!
  const childClientTables = [
    'assignments',
    'goals',
    'plans',
    'stories',
    'authorizations',
    'appointments',
    'sessions',
    'abc_logs',
    'supervision_logs',
    'behavior_programs',
    'behavior_events',
    'session_events',
    'task_analyses',
    'fidelity_ioa_logs',
    'client_assessments',
    'assessment_findings',
    'smart_goal_drafts',
    'reauth_reports'
  ];

  // Build sequential 1..N target IDs (two-phase via +1,000,000 offset prevents any primary-key collisions)
  const OFFSET = 1000000;
  existingClients.forEach((c, idx) => {
    const oldId = Number(c.id);
    const newId = idx + 1;
    mapping.push({ oldId, newId, name: c.name });
  });

  const needsRemap = mapping.some((m) => m.oldId !== m.newId);
  if (needsRemap) {
    // Phase 1: move all affected rows to temporary IDs
    mapping.forEach((m) => {
      if (m.oldId === m.newId) return;
      const tmpId = OFFSET + m.newId;
      run('UPDATE clients SET id=? WHERE id=?', tmpId, m.oldId);
      childClientTables.forEach((tbl) => {
        run(`UPDATE ${tbl} SET client_id=? WHERE client_id=?`, tmpId, m.oldId);
      });
    });
    // Phase 2: move temporary IDs to final compacted 1..N IDs
    mapping.forEach((m) => {
      if (m.oldId === m.newId) return;
      const tmpId = OFFSET + m.newId;
      run('UPDATE clients SET id=? WHERE id=?', m.newId, tmpId);
      childClientTables.forEach((tbl) => {
        run(`UPDATE ${tbl} SET client_id=? WHERE client_id=?`, m.newId, tmpId);
      });
    });
  }

  // Update schedule notification client_id references
  const remapByOld = new Map(mapping.map((m) => [m.oldId, m.newId]));
  const cfg = getScheduleConfig(uClinic);
  if (Array.isArray(cfg.notifications)) {
    const validIds = new Set(mapping.map((m) => m.newId));
    cfg.notifications = cfg.notifications
      .map((n) => {
        if (!n || n.client_id === undefined || n.client_id === null) return n;
        const mapped = remapByOld.get(Number(n.client_id));
        return mapped ? { ...n, client_id: mapped } : n;
      })
      .filter((n) => !n || !n.client_id || validIds.has(Number(n.client_id)));
    saveScheduleConfig(cfg, uClinic);
  }

  // Reset client auto-increment / sequence and clear old client tombstones so next added client gets N + 1
  if (typeof db.clearDeletedIds === 'function') db.clearDeletedIds('clients');
  if (typeof db.resetAutoId === 'function') db.resetAutoId('clients', mapping.length);
  try { run('DELETE FROM sqlite_sequence WHERE name=?', 'clients'); } catch {}

  // Persist authoritative workspace_state flag so cold Vercel boots NEVER re-introduce deleted demo clients on top of re-indexed clients
  const nowIso = new Date().toISOString();
  const wsVal = JSON.stringify({ demoClientsPurged: true, reindexedAt: nowIso, clientCount: mapping.length });
  const exMeta = get('SELECT key FROM meta WHERE key=?', 'workspace_state');
  if (exMeta) {
    run('UPDATE meta SET value_json=?, updated_at=? WHERE key=?', wsVal, nowIso, 'workspace_state');
  } else {
    run('INSERT INTO meta(key,value_json,updated_at) VALUES(?,?,?)', 'workspace_state', wsVal, nowIso);
  }

  if (ctx) ctx.forceCloudSyncAll = true;
  logAudit(u, {
    entity_type: 'client',
    entity_id: mapping[0] ? mapping[0].newId : 0,
    action: 'REINDEX_CLIENTS',
    details: `Compacted ${mapping.length} client index(es) sequentially starting at #1`
  });

  const finalClients = all('SELECT id, name FROM clients ORDER BY id ASC')
    .filter((c) => u.role === 'SUPER_ADMIN' || (Number(c.clinic_id) || 1) === uClinic)
    .map((c) => ({ id: Number(c.id), name: c.name }));
  return { ok: true, mapping, clients: finalClients, nextId: finalClients.length + 1 };
});

route('POST', '/api/clients/:id/archive', (u, _b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const cid = +p.id;
  if (!cid) bad(400, 'Invalid client ID');
  const c = get('SELECT * FROM clients WHERE id=?', cid);
  if (!c) bad(404, 'Client not found');
  clientOr403(u, cid);
  const nowIso = new Date().toISOString();
  run('UPDATE clients SET status=?, archived_at=?, archived_by=? WHERE id=?', 'archived', nowIso, u.name, cid);
  logAudit(u, {
    client_id: cid,
    entity_type: 'client',
    entity_id: cid,
    action: 'ARCHIVE_CLIENT',
    phi_access: 1,
    details: `Discharged/archived client #${cid} (${c.name}) per HIPAA retention policy`
  });
  return { ok: true, id: cid, status: 'archived', archived_at: nowIso };
});

route('POST', '/api/clients/:id/restore', (u, _b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const cid = +p.id;
  if (!cid) bad(400, 'Invalid client ID');
  const c = get('SELECT * FROM clients WHERE id=?', cid);
  if (!c) bad(404, 'Client not found');
  clientOr403(u, cid);
  run('UPDATE clients SET status=?, archived_at=?, archived_by=? WHERE id=?', 'active', '', '', cid);
  logAudit(u, {
    client_id: cid,
    entity_type: 'client',
    entity_id: cid,
    action: 'RESTORE_CLIENT',
    phi_access: 1,
    details: `Restored archived client #${cid} (${c.name}) to active caseload`
  });
  return { ok: true, id: cid, status: 'active' };
});

route('GET', '/api/clients/:id/assignments', (u, _b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const cid = +p.id;
  const c = get('SELECT id,name,clinic_id,parent_id FROM clients WHERE id=?', cid);
  if (!c) bad(404, 'Client not found');
  clientOr403(u, cid);
  const cClinic = Number(c.clinic_id) || 1;
  const assignedRows = all('SELECT client_id,user_id FROM assignments WHERE client_id=?', cid);
  const assignedIds = assignedRows.map((a) => Number(a.user_id));
  const assignedSet = new Set(assignedIds);
  const clinicUsers = all('SELECT id,name,email,role,clinic_id,status,created_at FROM users')
    .filter((usr) => (u.role === 'SUPER_ADMIN' || (Number(usr.clinic_id) || 1) === cClinic) && String(usr.status || 'active') !== 'disabled');
  const availableRbts = clinicUsers.filter((usr) => usr.role === 'RBT').map(({ id, name, email }) => ({ id, name, email }));
  const availableParents = clinicUsers.filter((usr) => usr.role === 'PARENT').map(({ id, name, email }) => ({ id, name, email }));
  const assignedRbts = availableRbts.filter((r) => assignedSet.has(Number(r.id)));
  const parentUser = c.parent_id ? (availableParents.find((pr) => Number(pr.id) === Number(c.parent_id)) || null) : null;
  const staff = clinicUsers
    .filter((usr) => ['RBT', 'BCBA'].includes(usr.role))
    .map((usr) => {
      const prof = hydrateStaffProfile(u, usr, { includeAudit: false, includeDocuments: false });
      return {
        id: usr.id,
        name: usr.name,
        role: usr.role,
        job_title: prof.job_title,
        employment_status: prof.employment_status,
        credential_type: prof.credential_type,
        cert_expiration_date: prof.cert_expiration_date,
        compliance_status: prof.compliance_status,
        compliance_label: prof.compliance_label,
        supervising_bcba: prof.supervising_bcba,
        assigned_clients_count: prof.assigned_clients_count,
        is_assigned: assignedSet.has(Number(usr.id))
      };
    });
  return {
    client_id: cid,
    client_name: c.name,
    assigned_rbt_ids: assignedIds,
    assigned_user_ids: assignedIds,
    assigned_rbts: assignedRbts,
    staff,
    parent_id: c.parent_id ? Number(c.parent_id) : null,
    parent_user: parentUser,
    available_rbts: availableRbts,
    available_parents: availableParents
  };
});

route('PUT', '/api/clients/:id/assignments', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const cid = +p.id;
  const c = get('SELECT id,name,clinic_id,parent_id FROM clients WHERE id=?', cid);
  if (!c) bad(404, 'Client not found');
  clientOr403(u, cid);
  const cClinic = Number(c.clinic_id) || 1;

  if (PRODUCTION_MODE && b.parent_id !== undefined) {
    bad(400, 'Use the verified caregiver portal controls to change caregiver access.');
  }

  if (Array.isArray(b.rbt_ids)) {
    const cleanIds = [...new Set(b.rbt_ids.map(Number).filter(Boolean))];
    for (const rid of cleanIds) {
      const rbtUsr = get('SELECT id,role,clinic_id,status FROM users WHERE id=?', rid);
      if (!rbtUsr || rbtUsr.role !== 'RBT' || (Number(rbtUsr.clinic_id) || 1) !== cClinic || String(rbtUsr.status || 'active') === 'disabled') {
        bad(403, 'Cannot assign an RBT from another clinic or an inactive account.');
      }
    }
    run('DELETE FROM assignments WHERE client_id=?', cid);
    cleanIds.forEach((rid) => {
      run('INSERT INTO assignments VALUES(?,?)', cid, rid);
    });
  } else if (Array.isArray(b.user_ids)) {
    const cleanIds = [...new Set(b.user_ids.map(Number).filter(Boolean))];
    const validStaff = [];
    for (const uid of cleanIds) {
      const stUsr = get('SELECT id,name,email,role,clinic_id,status,created_at FROM users WHERE id=?', uid);
      if (!stUsr || !['RBT', 'BCBA'].includes(stUsr.role) || (u.role !== 'SUPER_ADMIN' && (Number(stUsr.clinic_id) || 1) !== cClinic) || String(stUsr.status || 'active') === 'disabled') {
        bad(403, 'Cannot assign a clinician from another clinic or an inactive account.');
      }
      validStaff.push(stUsr);
    }
    run('DELETE FROM assignments WHERE client_id=?', cid);
    validStaff.forEach((usr) => {
      run('INSERT INTO assignments VALUES(?,?)', cid, usr.id);
    });
    const primaryAssignedBcba = validStaff.find((s) => s.role === 'BCBA');
    if (primaryAssignedBcba) {
      validStaff.filter((s) => s.role === 'RBT').forEach((rbtUsr) => {
        const sp = getOrCreateStaffProfileRow(rbtUsr);
        if (sp && !sp.supervising_bcba_id) {
          run('UPDATE staff_profiles SET supervising_bcba_id=?, updated_by=?, updated_at=? WHERE id=?',
            primaryAssignedBcba.id, u.name, new Date().toISOString(), sp.id);
        }
      });
    }
  }

  if (b.parent_id !== undefined) {
    if (b.parent_id === null || b.parent_id === '' || Number(b.parent_id) === 0) {
      run('UPDATE clients SET parent_id=NULL WHERE id=?', cid);
    } else {
      const pid = Number(b.parent_id);
      const pUsr = get('SELECT id,role,clinic_id,status FROM users WHERE id=?', pid);
      if (!pUsr || pUsr.role !== 'PARENT' || (Number(pUsr.clinic_id) || 1) !== cClinic || String(pUsr.status || 'active') === 'disabled') {
        bad(403, 'Cannot link a parent/caregiver from another clinic or an inactive account.');
      }
      run('UPDATE clients SET parent_id=? WHERE id=?', pid, cid);
    }
  }

  logAudit(u, {
    client_id: cid,
    entity_type: 'assignments',
    entity_id: cid,
    action: 'UPDATE_CLIENT_CARE_TEAM',
    phi_access: 1,
    details: `Updated Care Team assignments for client #${cid} (${c.name})`
  });

  const updatedClient = get('SELECT id,name,clinic_id,parent_id FROM clients WHERE id=?', cid);
  const updatedIds = all('SELECT user_id FROM assignments WHERE client_id=?', cid).map((a) => Number(a.user_id));
  const assigned = updatedIds
    .map((uid) => get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', uid))
    .filter(Boolean)
    .map((usr) => {
      const pRow = hydrateStaffProfile(u, usr, { includeAudit: false, includeDocuments: false });
      return {
        id: pRow.user_id,
        name: pRow.name,
        role: pRow.role,
        job_title: pRow.job_title,
        compliance_status: pRow.compliance_status,
        compliance_label: pRow.compliance_label,
        cert_expiration_date: pRow.cert_expiration_date,
        assigned_clients_count: pRow.assigned_clients_count
      };
    });
  return {
    ok: true,
    client_id: cid,
    client_name: c.name,
    assigned_rbt_ids: updatedIds,
    assigned_user_ids: updatedIds,
    assigned,
    parent_id: updatedClient && updatedClient.parent_id ? Number(updatedClient.parent_id) : null
  };
});

route('DELETE', '/api/clients/:id', (u, _b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const cid = +p.id;
  if (!cid) bad(400, 'Invalid client ID');
  const c = get('SELECT * FROM clients WHERE id=?', cid);
  if (!c) bad(404, 'Client not found');
  clientOr403(u, cid);

  if (PRODUCTION_MODE) {
    if (clientHasClinicalRecords(cid)) {
      logAudit(u, {
        client_id: cid,
        entity_type: 'client',
        entity_id: cid,
        action: 'DELETE_CLIENT_BLOCKED_RETENTION',
        outcome: 'DENIED',
        phi_access: 1,
        details: `Blocked hard delete of client #${cid} (${c.name}) with existing clinical history`
      });
      bad(403, 'HIPAA & pediatric record retention rules prohibit hard-deleting clients with clinical history. Use Archive / Discharge instead.');
    }
    if (!['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)) {
      bad(403, 'Only a Practice Owner or Administrator may delete an empty draft client record in production.');
    }
  }

  // Cascade delete all client-linked clinical, scheduling & billing records (recording tombstones in MemoryDB for Firestore sync)
  const clientSessions = all('SELECT id FROM sessions WHERE client_id=?', cid);
  clientSessions.forEach((s) => run('DELETE FROM trials WHERE session_id=?', s.id));
  const clientGoals = all('SELECT id FROM goals WHERE client_id=?', cid);
  clientGoals.forEach((g) => run('DELETE FROM trials WHERE goal_id=?', g.id));

  const childTables = [
    'assignments',
    'goals',
    'plans',
    'stories',
    'authorizations',
    'appointments',
    'sessions',
    'abc_logs',
    'supervision_logs',
    'behavior_programs',
    'behavior_events',
    'session_events',
    'task_analyses',
    'fidelity_ioa_logs',
    'client_assessments',
    'assessment_findings',
    'smart_goal_drafts',
    'reauth_reports'
  ];
  childTables.forEach((tbl) => {
    run(`DELETE FROM ${tbl} WHERE client_id=?`, cid);
  });
  run('DELETE FROM clients WHERE id=?', cid);

  // Strip schedule update notifications tied to the removed client
  const uClinic = getUserClinicId(u);
  const cfg = getScheduleConfig(uClinic);
  if (Array.isArray(cfg.notifications)) {
    const before = cfg.notifications.length;
    cfg.notifications = cfg.notifications.filter((n) => Number(n && n.client_id) !== cid);
    if (cfg.notifications.length !== before) saveScheduleConfig(cfg, uClinic);
  }

  logAudit(u, {
    client_id: cid,
    entity_type: 'client',
    entity_id: cid,
    action: 'DELETE_CLIENT',
    details: `Deleted client #${cid} (${c.name}) and cascaded linked records`
  });
  return { deleted: true, id: cid, name: c.name };
});

route('PUT', '/api/clients/:id', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  clientOr403(u, +p.id);
  const f = ['name', 'dob', 'diagnosis', 'guardian', 'school', 'emergency', 'insurance', 'reinforcers', 'sensory', 'triggers', 'communication', 'crisis_plan', 'address', 'meeting_point'];
  run(`UPDATE clients SET ${f.map((x) => x + '=?').join(',')} WHERE id=?`, ...f.map((x) => b[x] ?? ''), +p.id);
  logAudit(u, { client_id: +p.id, entity_type: 'client', entity_id: +p.id, action: 'UPDATE_CLIENT_VITALS', details: `Updated Client 360 profile for ${b.name || 'Client'}` });
  return {};
});
route('POST', '/api/clients/:id/goals', (u, b, p) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (!b.title) bad(400, 'Title required');
  const domain = b.domain || 'DTT / Skill Acquisition';
  const promptStrategy = b.prompt_strategy || 'Least-to-Most';
  const scoringRule = b.scoring_rule === 'include_prompted' ? 'include_prompted' : 'independent_only';
  const masterySessions = Math.max(1, +b.mastery_sessions || 3);
  const opDef = String(b.operational_definition || '').trim();
  const onsetCrit = String(b.onset_criteria || '').trim();
  const offsetCrit = String(b.offset_criteria || '').trim();
  const examples = String(b.examples || '').trim();
  const nonExamples = String(b.non_examples || '').trim();
  const measType = String(b.measurement_type || 'trial_by_trial').trim();
  const secMeas = String(b.secondary_measurement || '').trim();
  const dataFieldsJson = Array.isArray(b.data_fields) ? JSON.stringify(b.data_fields) : (b.data_fields_json || '[]');
  const linkedFindingId = b.linked_finding_id ? Number(b.linked_finding_id) : null;
  const approvedBy = u.role === 'BCBA' || u.role === 'OWNER' ? `${u.name} (${u.role})` : '';
  const approvedAt = approvedBy ? new Date().toISOString() : '';
  const cfgPrompts = Array.isArray(b.configured_prompts) ? b.configured_prompts.join(',') : (Array.isArray(b.configuredPrompts) ? b.configuredPrompts.join(',') : String(b.configured_prompts || b.configuredPrompts || 'I,V,G').trim());

  const r = run(
    'INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions,operational_definition,onset_criteria,offset_criteria,examples,non_examples,measurement_type,secondary_measurement,data_fields_json,linked_finding_id,approved_by,approved_at,configured_prompts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    +p.id, b.title, +b.baseline || 0, +b.target || 80, domain, promptStrategy, scoringRule, masterySessions, opDef, onsetCrit, offsetCrit, examples, nonExamples, measType, secMeas, dataFieldsJson, linkedFindingId, approvedBy, approvedAt, cfgPrompts || 'I,V,G'
  );
  const gid = Number(r.lastInsertRowid);
  let linkedTaId = null;
  const rawTaSteps = Array.isArray(b.task_analysis_steps)
    ? b.task_analysis_steps.map((s) => String(s).trim()).filter(Boolean)
    : String(b.task_analysis_steps || '').split('\n').map((s) => s.replace(/^\d+[\.\)]\s*/, '').trim()).filter(Boolean);
  if (rawTaSteps.length > 0) {
    const tr = run('INSERT INTO task_analyses(client_id,title,chaining_type,steps_json,logs_json,status) VALUES(?,?,?,?,?,?)',
      +p.id, b.title, b.chaining_type || 'Total-Task Presentation', JSON.stringify(rawTaSteps), '[]', 'active');
    linkedTaId = Number(tr.lastInsertRowid);
    logAudit(u, { client_id: +p.id, entity_type: 'task_analysis', entity_id: linkedTaId, action: 'CREATE_TASK_ANALYSIS', details: `Created linked Task Analysis "${b.title}" (${rawTaSteps.length} steps) from Skill Target #${gid}` });
  }
  logAudit(u, { client_id: +p.id, entity_type: 'goal', entity_id: gid, action: 'CREATE_GOAL', details: `Created goal "${b.title}" (Measure: ${measType}, Target: ${+b.target || 80}% across ${masterySessions} sessions, Prompts: ${cfgPrompts || 'I,V,G'})` });
  const g = get('SELECT * FROM goals WHERE id=?', gid);
  return { id: gid, linked_task_analysis_id: linkedTaId, goal: g ? goalProgress(g) : null };
});
route('GET', '/api/goals/:id', (u, b, p) => {
  const g = get('SELECT * FROM goals WHERE id=?', +p.id);
  if (!g) bad(404, 'Goal not found');
  clientOr403(u, g.client_id);
  const prog = goalProgress(g);
  const client = get('SELECT id,name FROM clients WHERE id=?', g.client_id);
  const rawTrials = all('SELECT * FROM trials WHERE goal_id=? ORDER BY id DESC', g.id);
  const sum = G.summarize(rawTrials, g.scoring_rule || 'independent_only');
  return {
    ...prog,
    client_name: client ? client.name : '',
    total_trials: rawTrials.length,
    opportunities_presented: sum.opportunities,
    prompt_totals: sum.counts,
    summary_stats: sum,
    recent_trials: rawTrials.slice(0, 25)
  };
});
route('PUT', '/api/goals/:id', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const g = get('SELECT * FROM goals WHERE id=?', +p.id);
  if (!g) bad(404, 'Goal not found');
  clientOr403(u, g.client_id);
  const title = (b.title ?? g.title).trim();
  if (!title) bad(400, 'Title required');
  const baseline = b.baseline !== undefined ? +b.baseline : g.baseline;
  const target = b.target !== undefined ? +b.target : g.target;
  const status = b.status || g.status || 'active';
  const domain = b.domain || g.domain || 'DTT / Skill Acquisition';
  const promptStrategy = b.prompt_strategy || g.prompt_strategy || 'Least-to-Most';
  const scoringRule = b.scoring_rule || g.scoring_rule || 'independent_only';
  const masterySessions = b.mastery_sessions !== undefined ? Math.max(1, +b.mastery_sessions) : (g.mastery_sessions || 3);
  const opDef = b.operational_definition !== undefined ? String(b.operational_definition).trim() : (g.operational_definition || '');
  const onsetCrit = b.onset_criteria !== undefined ? String(b.onset_criteria).trim() : (g.onset_criteria || '');
  const offsetCrit = b.offset_criteria !== undefined ? String(b.offset_criteria).trim() : (g.offset_criteria || '');
  const examples = b.examples !== undefined ? String(b.examples).trim() : (g.examples || '');
  const nonExamples = b.non_examples !== undefined ? String(b.non_examples).trim() : (g.non_examples || '');
  const measType = b.measurement_type !== undefined ? String(b.measurement_type).trim() : (g.measurement_type || 'trial_by_trial');
  const secMeas = b.secondary_measurement !== undefined ? String(b.secondary_measurement).trim() : (g.secondary_measurement || '');
  const cfgPrompts = b.configured_prompts !== undefined || b.configuredPrompts !== undefined
    ? (Array.isArray(b.configured_prompts) ? b.configured_prompts.join(',') : (Array.isArray(b.configuredPrompts) ? b.configuredPrompts.join(',') : String(b.configured_prompts || b.configuredPrompts || 'I,V,G').trim()))
    : (g.configured_prompts || 'I,V,G');
  run(
    'UPDATE goals SET title=?,baseline=?,target=?,status=?,domain=?,prompt_strategy=?,scoring_rule=?,mastery_sessions=?,operational_definition=?,onset_criteria=?,offset_criteria=?,examples=?,non_examples=?,measurement_type=?,secondary_measurement=?,configured_prompts=? WHERE id=?',
    title, baseline, target, status, domain, promptStrategy, scoringRule, masterySessions, opDef, onsetCrit, offsetCrit, examples, nonExamples, measType, secMeas, cfgPrompts || 'I,V,G', g.id
  );
  logAudit(u, { client_id: g.client_id, entity_type: 'goal', entity_id: g.id, action: 'UPDATE_GOAL', details: `Updated goal "${title}" -> Status: ${status}, Target: ${target}%, Measure: ${measType}, Prompts: ${cfgPrompts || 'I,V,G'}` });
  const updated = get('SELECT * FROM goals WHERE id=?', g.id);
  return goalProgress(updated);
});

// ---------- ABA Assessment Reference Library, Findings & Smart Goal Builder API ----------
route('GET', '/api/assessments/library', (u) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  return {
    instruments: G.ASSESSMENT_REFERENCE_LIBRARY,
    measurementLibrary: G.MEASUREMENT_RECOMMENDATION_LIBRARY,
    qualityRules: G.VAGUE_GOAL_QUALITY_RULES.map((r) => ({ id: r.id, flagLabel: r.flagLabel, clarifyingQuestion: r.clarifyingQuestion })),
    copyrightSafeguard: 'This reference library stores high-level assessment domain metadata and clinician-entered findings only. It does not reproduce proprietary assessment items, scoring tables, or test protocols, nor does it administer or auto-score standardized tests.'
  };
});

route('POST', '/api/smart-goal-builder/analyze', (u, b) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const rawGoalText = String(b.rawGoalText || b.goalText || b.title || '').trim();
  if (!rawGoalText) bad(400, 'Goal or target behavior statement is required for analysis');
  let clientName = b.clientName || 'Learner';
  let commModality = b.communicationModality || 'Vocal / AAC / PECS';
  const reqCid = b.clientId || b.client_id;
  if (reqCid) {
    const c = get('SELECT * FROM clients WHERE id=?', +reqCid);
    if (c) {
      clientName = c.name;
      commModality = c.communication || commModality;
    }
  }
  return G.analyzeSmartGoal({
    rawGoalText,
    goalType: b.goalType,
    domain: b.domain,
    clientName,
    communicationModality: commModality,
    findingId: b.findingId || null,
    findingText: b.findingText || '',
    baselineData: b.baselineData || '',
    masteryCriteria: b.masteryCriteria || ''
  });
});

route('GET', '/api/clients/:id/assessments', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const assessments = all('SELECT * FROM client_assessments WHERE client_id=? ORDER BY id DESC', c.id);
  const findings = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', c.id);
  const skillGapAnalysis = G.organizeSkillGapsFromFindings(findings, c.name, c.communication || 'Vocal / AAC');
  const smartGoalDrafts = all('SELECT * FROM smart_goal_drafts WHERE client_id=? ORDER BY id DESC', c.id).map((d) => ({
    ...d,
    data_fields: parse(d.data_fields_json) || [],
    sample_rows: parse(d.sample_rows_json) || [],
    clarity: parse(d.clarity_json) || {}
  }));
  return {
    clientId: c.id,
    clientName: c.name,
    communicationModality: c.communication || 'Vocal',
    library: G.ASSESSMENT_REFERENCE_LIBRARY,
    measurementLibrary: G.MEASUREMENT_RECOMMENDATION_LIBRARY,
    assessments,
    findings,
    skillGapAnalysis,
    smartGoalDrafts
  };
});

route('POST', '/api/clients/:id/assessments', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  clientOr403(u, p.id);
  const refId = String(b.assessment_ref_id || 'vbmapp').trim();
  const refObj = G.ASSESSMENT_REFERENCE_LIBRARY.find((x) => x.id === refId) || G.ASSESSMENT_REFERENCE_LIBRARY[0];
  const assessmentName = String(b.assessment_name || refObj.shortName).trim();
  const edition = String(b.edition || '').trim();
  const assessorName = String(b.assessor_name || u.name).trim();
  const assessorRole = String(b.assessor_role || u.role).trim();
  const assessmentDate = String(b.assessment_date || getLocalDate()).trim();
  const reportDate = String(b.report_date || assessmentDate).trim();
  const status = String(b.status || 'Completed').trim();
  const notes = String(b.notes || '').trim();
  const nowIso = new Date().toISOString();

  const r = run(
    'INSERT INTO client_assessments(client_id,assessment_ref_id,assessment_name,edition,assessor_name,assessor_role,assessment_date,report_date,status,notes,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    +p.id, refId, assessmentName, edition, assessorName, assessorRole, assessmentDate, reportDate, status, notes, nowIso
  );
  const newId = Number(r.lastInsertRowid);
  logAudit(u, { client_id: +p.id, entity_type: 'client_assessment', entity_id: newId, action: 'LOG_ASSESSMENT_RECORD', details: `Logged ${assessmentName} assessment metadata (${assessmentDate})` });
  return { id: newId, assessment: get('SELECT * FROM client_assessments WHERE id=?', newId) };
});

route('POST', '/api/clients/:id/assessment-findings', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const findingText = String(b.finding_text || '').trim();
  if (!findingText) bad(400, 'Clinician-entered assessment finding text is required');
  const assessmentId = b.assessment_id ? Number(b.assessment_id) : null;
  const instRef = b.instrument_id ? G.ASSESSMENT_REFERENCE_LIBRARY.find(i => i.id === String(b.instrument_id).toLowerCase()) : null;
  const assessmentName = String(b.assessment_name || (instRef && (instRef.shortName || instRef.name)) || 'VB-MAPP').trim();
  const domain = String(b.domain || 'Requests (Mands)').trim();
  const resultValue = String(b.result_value || b.score_or_level || '').trim();
  const evidenceSource = String(b.evidence_source || 'Clinician Assessment Summary & Direct Probe').trim();
  const context = String(b.context || 'Clinic / Home').trim();
  const strengths = String(b.strengths || '').trim();
  const supportNeeds = String(b.support_needs || '').trim();
  const missingInfoFlag = String(b.missing_info_flag || '').trim();
  const priorityStatus = String(b.priority_status || 'priority_goal').trim();
  const nowIso = new Date().toISOString();

  const r = run(
    'INSERT INTO assessment_findings(client_id,assessment_id,assessment_name,domain,finding_text,result_value,evidence_source,context,strengths,support_needs,missing_info_flag,priority_status,entered_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    +p.id, assessmentId, assessmentName, domain, findingText, resultValue, evidenceSource, context, strengths, supportNeeds, missingInfoFlag, priorityStatus, `${u.name} (${u.role})`, nowIso
  );
  const fid = Number(r.lastInsertRowid);
  logAudit(u, { client_id: +p.id, entity_type: 'assessment_finding', entity_id: fid, action: 'ADD_ASSESSMENT_FINDING', details: `Entered ${assessmentName} finding in ${domain}: "${findingText.slice(0, 80)}"` });
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  const allFindings = all('SELECT * FROM assessment_findings WHERE client_id=? ORDER BY id DESC', +p.id);
  return {
    id: fid,
    finding: get('SELECT * FROM assessment_findings WHERE id=?', fid),
    skillGapAnalysis: G.organizeSkillGapsFromFindings(allFindings, c ? c.name : 'Learner', c ? c.communication : 'Vocal')
  };
});

route('PATCH', '/api/assessment-findings/:id', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const f = get('SELECT * FROM assessment_findings WHERE id=?', +p.id);
  if (!f) bad(404, 'Assessment finding not found');
  clientOr403(u, f.client_id);
  const priorityStatus = b.priority_status !== undefined ? String(b.priority_status).trim() : f.priority_status;
  const findingText = b.finding_text !== undefined ? String(b.finding_text).trim() : f.finding_text;
  const resultValue = b.result_value !== undefined ? String(b.result_value).trim() : f.result_value;
  run('UPDATE assessment_findings SET priority_status=?, finding_text=?, result_value=? WHERE id=?', priorityStatus, findingText, resultValue, f.id);
  logAudit(u, { client_id: f.client_id, entity_type: 'assessment_finding', entity_id: f.id, action: 'UPDATE_FINDING_PRIORITY', details: `Updated finding #${f.id} priority to ${priorityStatus}` });
  return get('SELECT * FROM assessment_findings WHERE id=?', f.id);
});

route('POST', '/api/clients/:id/smart-goal-drafts', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  clientOr403(u, p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const rawGoalText = String(b.raw_goal_text || b.rawGoalText || '').trim();
  if (!rawGoalText) bad(400, 'Goal text is required');
  const analysis = G.analyzeSmartGoal({
    rawGoalText,
    goalType: b.goal_type || b.goalType,
    domain: b.domain,
    clientName: c.name,
    communicationModality: c.communication || 'Vocal / AAC',
    findingId: b.finding_id || b.findingId || null,
    findingText: b.finding_text || b.findingText || '',
    baselineData: b.baseline_data || '',
    masteryCriteria: b.mastery_criteria || ''
  });
  const nowIso = new Date().toISOString();
  const toStr = (val) => Array.isArray(val) ? val.join('; ') : String(val || '');
  const r = run(
    'INSERT INTO smart_goal_drafts(client_id,finding_id,goal_type,raw_goal_text,refined_goal_text,domain,operational_definition,onset_criteria,offset_criteria,episode_rule,examples,non_examples,exclusions,primary_measurement,secondary_measurement,measurement_rationale,data_fields_json,sample_rows_json,clarity_json,baseline_data,mastery_criteria,status,created_by,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    c.id,
    b.finding_id || b.findingId || null,
    b.goal_type || analysis.goalType,
    rawGoalText,
    b.refined_goal_text || analysis.clarityCheck.refinedGoalText,
    b.domain || analysis.domain,
    b.operational_definition || analysis.operationalDefinition.targetResponse,
    b.onset_criteria || analysis.operationalDefinition.onsetCriteria,
    b.offset_criteria || analysis.operationalDefinition.offsetCriteria,
    b.episode_rule || analysis.operationalDefinition.episodeRule,
    toStr(b.examples || analysis.operationalDefinition.examples),
    toStr(b.non_examples || analysis.operationalDefinition.nonExamples),
    toStr(b.exclusions || analysis.operationalDefinition.exclusions),
    b.primary_measurement || analysis.measurementPlan.primaryMeasurement,
    b.secondary_measurement !== undefined ? b.secondary_measurement : (analysis.measurementPlan.secondaryMeasurement || ''),
    b.measurement_rationale || analysis.measurementPlan.rationale,
    JSON.stringify(b.data_fields || analysis.dataCollectionPlan.dataFields),
    JSON.stringify(b.sample_rows || b.sample_table || analysis.dataCollectionPlan.sampleRows),
    JSON.stringify(analysis.clarityCheck),
    String(b.baseline_data || ''),
    String(b.mastery_criteria || analysis.masteryRecommendation.suggestedCriterion),
    'draft',
    `${u.name} (${u.role})`,
    nowIso
  );
  const did = Number(r.lastInsertRowid);
  logAudit(u, { client_id: c.id, entity_type: 'smart_goal_draft', entity_id: did, action: 'CREATE_SMART_GOAL_DRAFT', details: `Created Smart Goal Draft "${rawGoalText.slice(0, 70)}" [Status: draft — Awaiting BCBA Approval]` });
  const row = get('SELECT * FROM smart_goal_drafts WHERE id=?', did);
  const draftObj = {
    ...row,
    data_fields: parse(row.data_fields_json) || [],
    sample_rows: parse(row.sample_rows_json) || [],
    clarity: parse(row.clarity_json) || {}
  };
  return {
    id: did,
    status: 'draft',
    draft: draftObj,
    analysis
  };
});

route('PUT', '/api/smart-goal-drafts/:id', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const d = get('SELECT * FROM smart_goal_drafts WHERE id=?', +p.id);
  if (!d) bad(404, 'Smart Goal Draft not found');
  clientOr403(u, d.client_id);

  const refined = b.refined_goal_text !== undefined ? String(b.refined_goal_text).trim() : d.refined_goal_text;
  const domain = b.domain !== undefined ? String(b.domain).trim() : d.domain;
  const opDef = b.operational_definition !== undefined ? String(b.operational_definition).trim() : d.operational_definition;
  const onset = b.onset_criteria !== undefined ? String(b.onset_criteria).trim() : d.onset_criteria;
  const offset = b.offset_criteria !== undefined ? String(b.offset_criteria).trim() : d.offset_criteria;
  const epRule = b.episode_rule !== undefined ? String(b.episode_rule).trim() : d.episode_rule;
  const ex = b.examples !== undefined ? String(b.examples).trim() : d.examples;
  const nonEx = b.non_examples !== undefined ? String(b.non_examples).trim() : d.non_examples;
  const excl = b.exclusions !== undefined ? String(b.exclusions).trim() : d.exclusions;
  const primMeas = b.primary_measurement !== undefined ? String(b.primary_measurement).trim() : d.primary_measurement;
  const secMeas = b.secondary_measurement !== undefined ? String(b.secondary_measurement).trim() : d.secondary_measurement;
  const rationale = b.measurement_rationale !== undefined ? String(b.measurement_rationale).trim() : d.measurement_rationale;
  const bData = b.baseline_data !== undefined ? String(b.baseline_data).trim() : d.baseline_data;
  const mast = b.mastery_criteria !== undefined ? String(b.mastery_criteria).trim() : d.mastery_criteria;

  run(
    'UPDATE smart_goal_drafts SET refined_goal_text=?,domain=?,operational_definition=?,onset_criteria=?,offset_criteria=?,episode_rule=?,examples=?,non_examples=?,exclusions=?,primary_measurement=?,secondary_measurement=?,measurement_rationale=?,baseline_data=?,mastery_criteria=? WHERE id=?',
    refined, domain, opDef, onset, offset, epRule, ex, nonEx, excl, primMeas, secMeas, rationale, bData, mast, d.id
  );
  logAudit(u, { client_id: d.client_id, entity_type: 'smart_goal_draft', entity_id: d.id, action: 'EDIT_SMART_GOAL_DRAFT', details: `Edited Smart Goal Draft #${d.id} ("${refined.slice(0, 60)}")` });
  const updated = get('SELECT * FROM smart_goal_drafts WHERE id=?', d.id);
  return {
    ...updated,
    data_fields: parse(updated.data_fields_json) || [],
    sample_rows: parse(updated.sample_rows_json) || [],
    clarity: parse(updated.clarity_json) || {}
  };
});

route('POST', '/api/smart-goal-drafts/:id/approve', (u, b, p) => {
  // Clinical Guardrail: Only a BCBA (or Practice Owner) can approve and activate a Smart Goal Draft into an active program
  need(u, 'BCBA', 'OWNER');
  const d = get('SELECT * FROM smart_goal_drafts WHERE id=?', +p.id);
  if (!d) bad(404, 'Smart Goal Draft not found');
  clientOr403(u, d.client_id);

  const nowIso = new Date().toISOString();
  const approverLabel = `${u.name} (${u.role})`;
  const finalTitle = String(b.refined_goal_text || d.refined_goal_text || d.raw_goal_text).trim();
  const finalOpDef = String(b.operational_definition || d.operational_definition || '').trim();
  const finalOnset = String(b.onset_criteria || d.onset_criteria || '').trim();
  const finalOffset = String(b.offset_criteria || d.offset_criteria || '').trim();
  const finalExamples = String(b.examples || d.examples || '').trim();
  const finalNonExamples = String(b.non_examples || d.non_examples || '').trim();
  const finalPrimaryMeas = String(b.primary_measurement || d.primary_measurement || 'trial_by_trial').trim();
  const finalSecondaryMeas = String(b.secondary_measurement !== undefined ? b.secondary_measurement : (d.secondary_measurement || '')).trim();
  const finalMastery = String(b.mastery_criteria || d.mastery_criteria || '80% across 3 consecutive sessions').trim();
  const finalBaseline = String(b.baseline_data || d.baseline_data || '0').trim();
  const finalDomain = String(b.domain || d.domain || 'Communication / Manding').trim();
  const goalType = String(b.goal_type || d.goal_type || 'skill_acquisition').trim();

  let activatedEntityType = 'goal';
  let activatedEntityId = null;

  if (goalType === 'behavior_reduction') {
    activatedEntityType = 'behavior_program';
    const initHist = buildInitialBehaviorHistory(
      { definition: finalOpDef, measurement_type: finalPrimaryMeas, updated_at: nowIso },
      approverLabel
    );
    const numBase = parseFloat(finalBaseline) || 0;
    const r = run(
      'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      d.client_id,
      finalTitle.slice(0, 80),
      finalOpDef,
      finalPrimaryMeas,
      b.function_hypothesis || 'Escape',
      'Mild / Moderate / Severe',
      finalOnset,
      finalOffset,
      finalExamples,
      finalNonExamples,
      finalBaseline,
      numBase,
      0,
      finalTitle,
      b.replacement_skill_goal || 'Functional communication replacement (FCT)',
      finalMastery,
      1,
      JSON.stringify(initHist),
      nowIso,
      approverLabel,
      'active'
    );
    activatedEntityId = Number(r.lastInsertRowid);
  } else {
    activatedEntityType = 'goal';
    const numBase = Math.min(100, Math.max(0, parseInt(finalBaseline, 10) || 20));
    const pctMatch = finalMastery.match(/(\d{1,3})\s*%/);
    const numTarget = pctMatch ? Math.min(100, Math.max(10, parseInt(pctMatch[1], 10))) : 80;
    const r = run(
      'INSERT INTO goals(client_id,title,baseline,target,domain,prompt_strategy,scoring_rule,mastery_sessions,operational_definition,onset_criteria,offset_criteria,examples,non_examples,measurement_type,secondary_measurement,data_fields_json,linked_finding_id,approved_by,approved_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      d.client_id,
      finalTitle,
      numBase,
      numTarget,
      finalDomain,
      'Least-to-Most',
      'independent_only',
      3,
      finalOpDef,
      finalOnset,
      finalOffset,
      finalExamples,
      finalNonExamples,
      finalPrimaryMeas,
      finalSecondaryMeas,
      d.data_fields_json || '[]',
      d.finding_id || null,
      approverLabel,
      nowIso
    );
    activatedEntityId = Number(r.lastInsertRowid);
  }

  run(
    'UPDATE smart_goal_drafts SET refined_goal_text=?,domain=?,operational_definition=?,onset_criteria=?,offset_criteria=?,examples=?,non_examples=?,primary_measurement=?,secondary_measurement=?,baseline_data=?,mastery_criteria=?,status=?,approved_by=?,approved_at=?,activated_entity_type=?,activated_entity_id=? WHERE id=?',
    finalTitle, finalDomain, finalOpDef, finalOnset, finalOffset, finalExamples, finalNonExamples, finalPrimaryMeas, finalSecondaryMeas, finalBaseline, finalMastery, 'approved', approverLabel, nowIso, activatedEntityType, activatedEntityId, d.id
  );
  logAudit(u, {
    client_id: d.client_id,
    entity_type: 'smart_goal_draft',
    entity_id: d.id,
    action: 'APPROVE_SMART_GOAL_DRAFT',
    details: `BCBA approved & activated Smart Goal Draft #${d.id} into active ${activatedEntityType} #${activatedEntityId} ("${finalTitle}")`
  });

  const updatedDraft = get('SELECT * FROM smart_goal_drafts WHERE id=?', d.id);
  return {
    id: d.id,
    status: 'approved',
    approved_by: approverLabel,
    approved_at: nowIso,
    activated_entity_type: activatedEntityType,
    activated_entity_id: activatedEntityId,
    draft: updatedDraft,
    activatedGoal: activatedEntityType === 'goal' ? get('SELECT * FROM goals WHERE id=?', activatedEntityId) : null,
    activatedBehavior: activatedEntityType === 'behavior_program' ? get('SELECT * FROM behavior_programs WHERE id=?', activatedEntityId) : null
  };
});
route('POST', '/api/goals/:id/status', (u, b, p) => {
  need(u, 'BCBA');
  if (!b.status) bad(400, 'Status required');
  const g = get('SELECT * FROM goals WHERE id=?', +p.id);
  if (!g) bad(404, 'Goal not found');
  clientOr403(u, g.client_id);
  run('UPDATE goals SET status=? WHERE id=?', b.status, +p.id);
  logAudit(u, { client_id: g.client_id, entity_type: 'goal', entity_id: g.id, action: 'CHANGE_GOAL_STATUS', details: `Changed goal "${g.title}" status to ${b.status}` });
  return { id: +p.id, status: b.status };
});
route('POST', '/api/clients/:id/auths', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  clientOr403(u, +p.id);
  const code = String(b.code || '').trim();
  if (!code) bad(400, 'CPT code is required');
  const authorized = Number(b.authorized);
  if (!Number.isFinite(authorized) || authorized <= 0 || authorized > 100000) {
    bad(400, 'Authorized units must be a positive number');
  }
  run('INSERT INTO authorizations(client_id,code,authorized,used) VALUES(?,?,?,0)', +p.id, code, Math.round(authorized));
  return { ok: true, client_id: +p.id, code, authorized: Math.round(authorized) };
});

// Target Behavior Program Definitions & Continuous / Interval Behavior Events
route('GET', '/api/measurement-methods/spec', () => ({
  methods: G.BEHAVIOR_MEASUREMENT_METHODS_SPEC,
  clinicalNote: 'Select measurement methods based on the behavior\'s operational definition and the clinical question being answered. Not every behavior needs multiple methods, and intensity ratings should use clearly defined, observable anchors.'
}));

route('GET', '/api/clients/:id/behaviors', (u, _b, p) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') return [];
  const bps = all('SELECT * FROM behavior_programs WHERE client_id=? ORDER BY id ASC', +p.id);
  const evs = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY ts DESC', +p.id);
  const abcs = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY ts DESC', +p.id);
  return bps.map((bp) => enrichBehaviorProgram(bp, evs, abcs));
});

route('POST', '/api/clients/:id/behaviors', (u, b, p) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (!b.name) bad(400, 'Behavior name required');
  const nowIso = new Date().toISOString();
  const nameVal = String(b.name).trim();
  const defText = String(b.operational_definition || b.definition || 'Observable maladaptive behavior episode').trim();
  const fnHyp = b.function_hypothesis || b.behavioral_function || 'Escape';
  const intCrit = b.intensity_criteria || 'Mild / Moderate / Severe';
  const onsetCrit = b.onset_criteria ?? b.onset ?? '';
  const offsetCrit = b.offset_criteria ?? b.offset ?? '';
  const exVal = b.examples ?? '';
  const nonExVal = b.non_examples ?? '';
  const repGoal = b.replacement_skill_goal ?? b.skill_acquisition_goal ?? '';
  const statusVal = b.status || 'active';

  const fallbackSingle = {
    measurement_type: b.measurement_type || 'frequency',
    baseline_rate: b.baseline_rate !== undefined && b.baseline_rate !== '' ? +b.baseline_rate : 0,
    baseline_data: b.baseline_data ?? '',
    target_rate: b.target_rate !== undefined && b.target_rate !== '' ? +b.target_rate : 0,
    reduction_goal: b.reduction_goal ?? '',
    mastery_criteria: b.mastery_criteria ?? ''
  };

  let normMethods = [];
  if (b.measurement_methods !== undefined || b.baseline_unit !== undefined || b.unit !== undefined) {
    const inputArr = b.measurement_methods !== undefined
      ? b.measurement_methods
      : [{
          method: b.measurement_type || 'frequency',
          baseline_value: b.baseline_value ?? b.baseline_rate ?? b.baseline_data ?? '',
          baseline_unit: b.baseline_unit ?? b.unit,
          baseline_observation_period: b.baseline_observation_period,
          target_value: b.target_value ?? b.target_rate ?? '',
          target_criterion: b.target_criterion ?? b.reduction_goal ?? '',
          target_unit: b.target_unit ?? b.baseline_unit ?? b.unit,
          mastery_criterion: b.mastery_criterion ?? b.mastery_criteria ?? '',
          mastery_timeframe: b.mastery_timeframe
        }];
    const valRes = G.validateAndNormalizeMeasurementMethods(inputArr, fallbackSingle, { strictValidation: true });
    if (!valRes.ok) bad(400, valRes.error);
    normMethods = valRes.methods;
  } else {
    normMethods = G.validateAndNormalizeMeasurementMethods(null, fallbackSingle, { strictValidation: false }).methods;
  }

  const primaryMethod = normMethods[0] || { method: 'frequency', baseline_value: 0, baseline_unit: 'episodes per hour', target_value: 0, target_criterion: '', mastery_criterion: '' };
  const measType = b.measurement_type || primaryMethod.method || 'frequency';
  const bRate = b.baseline_rate !== undefined && b.baseline_rate !== ''
    ? +b.baseline_rate
    : (!Number.isNaN(Number(primaryMethod.baseline_value)) && primaryMethod.baseline_value !== '' ? Number(primaryMethod.baseline_value) : 0);
  const bData = b.baseline_data ?? (normMethods.length > 1
    ? normMethods.map((m) => `${m.label}: ${m.baseline_value} ${m.baseline_unit}`).join(' · ')
    : (bRate ? `${bRate} ${primaryMethod.baseline_unit || ''}`.trim() : ''));
  const tRate = b.target_rate !== undefined && b.target_rate !== ''
    ? +b.target_rate
    : (!Number.isNaN(Number(primaryMethod.target_value)) && primaryMethod.target_value !== '' ? Number(primaryMethod.target_value) : 0);
  const redGoal = b.reduction_goal ?? (primaryMethod.target_criterion || (tRate ? `Reduce target behavior to ≤ ${tRate}` : ''));
  const mastCrit = b.mastery_criteria ?? (primaryMethod.mastery_criterion || '');

  const initHist = buildInitialBehaviorHistory(
    { definition: defText, measurement_type: measType, updated_at: nowIso },
    `${u.name} (${u.role})`
  );

  const r = run(
    'INSERT INTO behavior_programs(client_id,name,definition,measurement_type,function_hypothesis,intensity_criteria,onset_criteria,offset_criteria,examples,non_examples,baseline_data,baseline_rate,target_rate,reduction_goal,replacement_skill_goal,mastery_criteria,measurement_methods_json,version,version_history_json,updated_at,updated_by,status) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    +p.id, nameVal, defText, measType, fnHyp, intCrit, onsetCrit, offsetCrit, exVal, nonExVal, bData, bRate, tRate, redGoal, repGoal, mastCrit, JSON.stringify(normMethods), 1, JSON.stringify(initHist), nowIso, `${u.name} (${u.role})`, statusVal
  );
  const bid = Number(r.lastInsertRowid);
  logAudit(u, { client_id: +p.id, entity_type: 'behavior_program', entity_id: bid, action: 'CREATE_BEHAVIOR_PROGRAM', details: `Defined behavior "${nameVal}" (${normMethods.map((m) => m.method).join('+')}, v1)` });
  const created = get('SELECT * FROM behavior_programs WHERE id=?', bid);
  const enrichedCreated = enrichBehaviorProgram(created, [], []);
  return { ...enrichedCreated, id: bid, behavior: enrichedCreated };
});

route('GET', '/api/behaviors/:id', (u, b, p) => {
  const bp = get('SELECT * FROM behavior_programs WHERE id=?', +p.id);
  if (!bp) bad(404, 'Behavior program not found');
  clientOr403(u, bp.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const clientEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const clientAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', bp.client_id);
  return enrichBehaviorProgram(bp, clientEvents, clientAbc);
});

route('PUT', '/api/behaviors/:id', (u, b, p) => {
  const bp = get('SELECT * FROM behavior_programs WHERE id=?', +p.id);
  if (!bp) bad(404, 'Behavior program not found');
  clientOr403(u, bp.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const nowIso = new Date().toISOString();
  const prevMethods = G.validateAndNormalizeMeasurementMethods(parse(bp.measurement_methods_json), bp, { strictValidation: false }).methods;

  let nextMethods = prevMethods;
  if (b.measurement_methods !== undefined) {
    const valRes = G.validateAndNormalizeMeasurementMethods(b.measurement_methods, bp, { strictValidation: true });
    if (!valRes.ok) bad(400, valRes.error);
    nextMethods = valRes.methods;
  } else if (b.baseline_unit !== undefined || b.unit !== undefined) {
    const mTypeToCheck = b.measurement_type || bp.measurement_type || 'frequency';
    const valRes = G.validateAndNormalizeMeasurementMethods([{
      method: mTypeToCheck,
      baseline_value: b.baseline_value ?? b.baseline_rate ?? bp.baseline_rate,
      baseline_unit: b.baseline_unit ?? b.unit,
      target_value: b.target_value ?? b.target_rate ?? bp.target_rate,
      target_unit: b.target_unit ?? b.baseline_unit ?? b.unit
    }], bp, { strictValidation: true });
    if (!valRes.ok) bad(400, valRes.error);
    nextMethods = valRes.methods;
  } else if (b.measurement_type || b.baseline_rate !== undefined || b.target_rate !== undefined || b.reduction_goal !== undefined || b.mastery_criteria !== undefined) {
    // Sync primary method entry when legacy fields are updated directly
    const updatedPrimary = {
      ...(prevMethods[0] || {}),
      method: b.measurement_type || (prevMethods[0] && prevMethods[0].method) || bp.measurement_type || 'frequency',
      baseline_value: b.baseline_rate !== undefined && b.baseline_rate !== '' ? +b.baseline_rate : ((prevMethods[0] && prevMethods[0].baseline_value) ?? bp.baseline_rate),
      baseline_unit: b.measurement_type && b.measurement_type !== (prevMethods[0] && prevMethods[0].method)
        ? ((G.BEHAVIOR_MEASUREMENT_METHODS_SPEC[b.measurement_type] && G.BEHAVIOR_MEASUREMENT_METHODS_SPEC[b.measurement_type].defaultUnit) || 'episodes per hour')
        : ((prevMethods[0] && prevMethods[0].baseline_unit) || 'episodes per hour'),
      target_value: b.target_rate !== undefined && b.target_rate !== '' ? +b.target_rate : ((prevMethods[0] && prevMethods[0].target_value) ?? bp.target_rate),
      target_criterion: b.reduction_goal !== undefined ? String(b.reduction_goal) : ((prevMethods[0] && prevMethods[0].target_criterion) || bp.reduction_goal),
      mastery_criterion: b.mastery_criteria !== undefined ? String(b.mastery_criteria) : ((prevMethods[0] && prevMethods[0].mastery_criterion) || bp.mastery_criteria)
    };
    const syncedArr = [updatedPrimary, ...prevMethods.slice(1)];
    nextMethods = G.validateAndNormalizeMeasurementMethods(syncedArr, bp, { strictValidation: false }).methods;
  }

  const primaryNext = nextMethods[0] || {};
  const nextName = b.name !== undefined && String(b.name).trim() ? String(b.name).trim() : bp.name;
  const nextDef = (b.operational_definition !== undefined ? String(b.operational_definition).trim() : (b.definition !== undefined ? String(b.definition).trim() : bp.definition)) || bp.definition;
  const nextMeas = b.measurement_type || ( b.measurement_methods !== undefined && primaryNext.method ? primaryNext.method : (bp.measurement_type || 'frequency') );
  const nextFn = b.function_hypothesis || b.behavioral_function || bp.function_hypothesis || 'Escape';
  const nextInt = b.intensity_criteria !== undefined ? String(b.intensity_criteria) : (bp.intensity_criteria || '');
  const nextOnset = b.onset_criteria !== undefined ? String(b.onset_criteria) : (b.onset !== undefined ? String(b.onset) : (bp.onset_criteria || ''));
  const nextOffset = b.offset_criteria !== undefined ? String(b.offset_criteria) : (b.offset !== undefined ? String(b.offset) : (bp.offset_criteria || ''));
  const nextEx = b.examples !== undefined ? String(b.examples) : (bp.examples || '');
  const nextNonEx = b.non_examples !== undefined ? String(b.non_examples) : (bp.non_examples || '');
  const nextBRate = b.baseline_rate !== undefined && b.baseline_rate !== ''
    ? +b.baseline_rate
    : (b.measurement_methods !== undefined && !Number.isNaN(Number(primaryNext.baseline_value)) && primaryNext.baseline_value !== '' ? Number(primaryNext.baseline_value) : (Number(bp.baseline_rate) || 0));
  const nextBData = b.baseline_data !== undefined
    ? String(b.baseline_data)
    : (b.measurement_methods !== undefined
        ? nextMethods.map((m) => `${m.label}: ${m.baseline_value} ${m.baseline_unit}`).join(' · ')
        : (bp.baseline_data || (nextBRate ? `${nextBRate}` : '')));
  const nextTRate = b.target_rate !== undefined && b.target_rate !== ''
    ? +b.target_rate
    : (b.measurement_methods !== undefined && !Number.isNaN(Number(primaryNext.target_value)) && primaryNext.target_value !== '' ? Number(primaryNext.target_value) : (Number(bp.target_rate) || 0));
  const nextRedGoal = b.reduction_goal !== undefined ? String(b.reduction_goal) : (b.measurement_methods !== undefined && primaryNext.target_criterion ? primaryNext.target_criterion : (bp.reduction_goal || ''));
  const nextRepGoal = b.replacement_skill_goal !== undefined ? String(b.replacement_skill_goal) : (b.skill_acquisition_goal !== undefined ? String(b.skill_acquisition_goal) : (bp.replacement_skill_goal || ''));
  const nextMast = b.mastery_criteria !== undefined ? String(b.mastery_criteria) : (b.measurement_methods !== undefined && primaryNext.mastery_criterion ? primaryNext.mastery_criterion : (bp.mastery_criteria || ''));
  const nextStatus = b.status || bp.status || 'active';

  const prevMethodsSummary = prevMethods.map((m) => `${m.method}(${m.baseline_value} ${m.baseline_unit} -> ${m.target_criterion})`).join('; ');
  const nextMethodsSummary = nextMethods.map((m) => `${m.method}(${m.baseline_value} ${m.baseline_unit} -> ${m.target_criterion})`).join('; ');

  const FIELD_COMPARISONS = [
    ['name', 'Behavior Name', bp.name || '', nextName],
    ['definition', 'Operational Definition', bp.definition || '', nextDef],
    ['onset_criteria', 'Onset Criteria', bp.onset_criteria || '', nextOnset],
    ['offset_criteria', 'Offset Criteria', bp.offset_criteria || '', nextOffset],
    ['examples', 'Examples', bp.examples || '', nextEx],
    ['non_examples', 'Non-Examples', bp.non_examples || '', nextNonEx],
    ['function_hypothesis', 'Behavioral Function', bp.function_hypothesis || '', nextFn],
    ['measurement_type', 'Measurement Method', bp.measurement_type || '', nextMeas],
    ['measurement_methods', 'Measurement Methods Configuration', prevMethodsSummary, nextMethodsSummary],
    ['intensity_criteria', 'Intensity Criteria', bp.intensity_criteria || '', nextInt],
    ['baseline_data', 'Baseline Data', bp.baseline_data || '', nextBData],
    ['baseline_rate', 'Baseline Rate', String(bp.baseline_rate ?? 0), String(nextBRate)],
    ['target_rate', 'Target Rate', String(bp.target_rate ?? 0), String(nextTRate)],
    ['reduction_goal', 'Behavior Reduction Goal', bp.reduction_goal || '', nextRedGoal],
    ['replacement_skill_goal', 'Skill Acquisition / Replacement Goal', bp.replacement_skill_goal || '', nextRepGoal],
    ['mastery_criteria', 'Mastery Criteria', bp.mastery_criteria || '', nextMast],
    ['status', 'Clinical Status', bp.status || 'active', nextStatus]
  ];

  const changes = [];
  FIELD_COMPARISONS.forEach(([field, label, prevVal, updVal]) => {
    if (String(prevVal).trim() !== String(updVal).trim()) {
      changes.push({
        field,
        label,
        previous: String(prevVal).trim() || '—',
        updated: String(updVal).trim() || '—'
      });
    }
  });

  let existingHistory = parse(bp.version_history_json);
  if (!Array.isArray(existingHistory) || !existingHistory.length) {
    existingHistory = buildInitialBehaviorHistory(bp);
  }
  const nextVersion = (Number(bp.version) || existingHistory.length || 1) + 1;
  const autoDesc = changes.length
    ? `Updated ${changes.map((c) => c.label).join(', ')}`
    : 'Reviewed and confirmed target behavior parameters';
  const changeSummary = b.change_summary && String(b.change_summary).trim()
    ? String(b.change_summary).trim()
    : autoDesc;

  const newEntry = {
    version: nextVersion,
    ts: nowIso,
    modified_by: u.name,
    modified_by_role: u.role,
    change_summary: changeSummary,
    previous_definition: bp.definition || '',
    updated_definition: nextDef,
    previous_measurement_type: bp.measurement_type || 'frequency',
    updated_measurement_type: nextMeas,
    changes
  };
  const nextHistory = [...existingHistory, newEntry];

  run(
    'UPDATE behavior_programs SET name=?,definition=?,measurement_type=?,function_hypothesis=?,intensity_criteria=?,onset_criteria=?,offset_criteria=?,examples=?,non_examples=?,baseline_data=?,baseline_rate=?,target_rate=?,reduction_goal=?,replacement_skill_goal=?,mastery_criteria=?,measurement_methods_json=?,version=?,version_history_json=?,updated_at=?,updated_by=?,status=? WHERE id=?',
    nextName, nextDef, nextMeas, nextFn, nextInt, nextOnset, nextOffset, nextEx, nextNonEx, nextBData, nextBRate, nextTRate, nextRedGoal, nextRepGoal, nextMast, JSON.stringify(nextMethods), nextVersion, JSON.stringify(nextHistory), nowIso, `${u.name} (${u.role})`, nextStatus, bp.id
  );

  logAudit(u, {
    client_id: bp.client_id,
    entity_type: 'behavior_program',
    entity_id: bp.id,
    action: 'UPDATE_BEHAVIOR_PROGRAM',
    details: `v${nextVersion} (${u.name}): ${changeSummary}`
  });

  const updatedRow = get('SELECT * FROM behavior_programs WHERE id=?', bp.id);
  const clientEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const clientAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const enrichedUpd = enrichBehaviorProgram(updatedRow, clientEvents, clientAbc);
  return { ...enrichedUpd, ok: true, id: bp.id, version: nextVersion, behavior: enrichedUpd };
});

// Add a measurement method to a behavior program without overwriting existing methods or historical data
route('POST', '/api/behaviors/:id/methods', (u, b, p) => {
  const bp = get('SELECT * FROM behavior_programs WHERE id=?', +p.id);
  if (!bp) bad(404, 'Behavior program not found');
  clientOr403(u, bp.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const valRes = G.validateAndNormalizeMeasurementMethods([b], bp, { strictValidation: true });
  if (!valRes.ok) bad(400, valRes.error);
  const newMethod = valRes.methods[0];

  const existingMethods = G.validateAndNormalizeMeasurementMethods(parse(bp.measurement_methods_json), bp, { strictValidation: false }).methods;
  const idx = existingMethods.findIndex((m) => m.method === newMethod.method);
  const nextMethods = idx >= 0
    ? existingMethods.map((m, i) => (i === idx ? { ...m, ...newMethod, id: m.id } : m))
    : [...existingMethods, { ...newMethod, id: `mm_${existingMethods.length + 1}_${newMethod.method}` }];

  const nowIso = new Date().toISOString();
  let existingHistory = parse(bp.version_history_json);
  if (!Array.isArray(existingHistory) || !existingHistory.length) existingHistory = buildInitialBehaviorHistory(bp);
  const nextVersion = (Number(bp.version) || existingHistory.length || 1) + 1;
  existingHistory.push({
    version: nextVersion,
    ts: nowIso,
    modified_by: u.name,
    modified_by_role: u.role,
    change_summary: `Added/updated measurement method "${newMethod.label}" (${newMethod.baseline_value} ${newMethod.baseline_unit})`,
    previous_definition: bp.definition || '',
    updated_definition: bp.definition || '',
    previous_measurement_type: bp.measurement_type || 'frequency',
    updated_measurement_type: bp.measurement_type || 'frequency',
    changes: [{ field: 'measurement_methods', label: 'Measurement Methods', previous: existingMethods.map((m) => m.method).join(', '), updated: nextMethods.map((m) => m.method).join(', ') }]
  });

  run(
    'UPDATE behavior_programs SET measurement_methods_json=?, version=?, version_history_json=?, updated_at=?, updated_by=? WHERE id=?',
    JSON.stringify(nextMethods), nextVersion, JSON.stringify(existingHistory), nowIso, `${u.name} (${u.role})`, bp.id
  );
  const updatedRow = get('SELECT * FROM behavior_programs WHERE id=?', bp.id);
  const clientEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const clientAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const enrichedAdd = enrichBehaviorProgram(updatedRow, clientEvents, clientAbc);
  return { ...enrichedAdd, ok: true, id: bp.id, version: nextVersion, behavior: enrichedAdd };
});

// Remove a measurement method from a behavior without deleting the behavior or erasing historical events
route('DELETE', '/api/behaviors/:id/methods/:methodKey', (u, b, p) => {
  const bp = get('SELECT * FROM behavior_programs WHERE id=?', +p.id);
  if (!bp) bad(404, 'Behavior program not found');
  clientOr403(u, bp.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const existingMethods = G.validateAndNormalizeMeasurementMethods(parse(bp.measurement_methods_json), bp, { strictValidation: false }).methods;
  const targetKey = String(p.methodKey || '').trim().toLowerCase();
  const filtered = existingMethods.filter((m) => String(m.method).toLowerCase() !== targetKey && String(m.id).toLowerCase() !== targetKey);
  if (filtered.length === existingMethods.length) {
    bad(404, `Measurement method "${p.methodKey}" not found on behavior "${bp.name}".`);
  }
  if (filtered.length === 0) {
    bad(400, 'Cannot remove the last remaining measurement method. Every target behavior must have at least one measurement method configured.');
  }

  const nowIso = new Date().toISOString();
  const nextPrimary = filtered[0].method;
  let existingHistory = parse(bp.version_history_json);
  if (!Array.isArray(existingHistory) || !existingHistory.length) existingHistory = buildInitialBehaviorHistory(bp);
  const nextVersion = (Number(bp.version) || existingHistory.length || 1) + 1;
  existingHistory.push({
    version: nextVersion,
    ts: nowIso,
    modified_by: u.name,
    modified_by_role: u.role,
    change_summary: `Removed measurement method "${p.methodKey}" from behavior "${bp.name}" (historical observations preserved)`,
    previous_definition: bp.definition || '',
    updated_definition: bp.definition || '',
    previous_measurement_type: bp.measurement_type || 'frequency',
    updated_measurement_type: nextPrimary,
    changes: [{ field: 'measurement_methods', label: 'Measurement Methods', previous: existingMethods.map((m) => m.method).join(', '), updated: filtered.map((m) => m.method).join(', ') }]
  });

  run(
    'UPDATE behavior_programs SET measurement_type=?, measurement_methods_json=?, version=?, version_history_json=?, updated_at=?, updated_by=? WHERE id=?',
    nextPrimary, JSON.stringify(filtered), nextVersion, JSON.stringify(existingHistory), nowIso, `${u.name} (${u.role})`, bp.id
  );
  const updatedRow = get('SELECT * FROM behavior_programs WHERE id=?', bp.id);
  const clientEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const clientAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const enrichedRem = enrichBehaviorProgram(updatedRow, clientEvents, clientAbc);
  return { ...enrichedRem, ok: true, id: bp.id, version: nextVersion, behavior: enrichedRem };
});

route('POST', '/api/behaviors/:id/archive', (u, b, p) => {
  const bp = get('SELECT * FROM behavior_programs WHERE id=?', +p.id);
  if (!bp) bad(404, 'Behavior program not found');
  clientOr403(u, bp.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const nowIso = new Date().toISOString();
  const nextStatus = b.status || (bp.status === 'archived' ? 'active' : 'archived');
  let existingHistory = parse(bp.version_history_json);
  if (!Array.isArray(existingHistory) || !existingHistory.length) {
    existingHistory = buildInitialBehaviorHistory(bp);
  }
  const nextVersion = (Number(bp.version) || existingHistory.length || 1) + 1;
  const summaryText = nextStatus === 'archived'
    ? (b.reason || 'Archived target behavior — historical observations remain preserved for clinical review.')
    : 'Restored archived target behavior to active status.';

  existingHistory.push({
    version: nextVersion,
    ts: nowIso,
    modified_by: u.name,
    modified_by_role: u.role,
    change_summary: summaryText,
    previous_definition: bp.definition || '',
    updated_definition: bp.definition || '',
    previous_measurement_type: bp.measurement_type || 'frequency',
    updated_measurement_type: bp.measurement_type || 'frequency',
    changes: [{ field: 'status', label: 'Clinical Status', previous: bp.status || 'active', updated: nextStatus }]
  });

  run(
    'UPDATE behavior_programs SET status=?, version=?, version_history_json=?, updated_at=?, updated_by=? WHERE id=?',
    nextStatus, nextVersion, JSON.stringify(existingHistory), nowIso, `${u.name} (${u.role})`, bp.id
  );
  logAudit(u, {
    client_id: bp.client_id,
    entity_type: 'behavior_program',
    entity_id: bp.id,
    action: nextStatus === 'archived' ? 'ARCHIVE_BEHAVIOR_PROGRAM' : 'RESTORE_BEHAVIOR_PROGRAM',
    details: `${nextStatus === 'archived' ? 'Archived' : 'Restored'} behavior "${bp.name}" (v${nextVersion})`
  });

  const updatedRow = get('SELECT * FROM behavior_programs WHERE id=?', bp.id);
  const clientEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', bp.client_id);
  const clientAbc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', bp.client_id);
  return { ok: true, id: bp.id, status: nextStatus, behavior: enrichBehaviorProgram(updatedRow, clientEvents, clientAbc) };
});

route('DELETE', '/api/behaviors/:id', (u, b, p, ctx) => {
  const bp = get('SELECT * FROM behavior_programs WHERE id=?', +p.id);
  if (!bp) bad(404, 'Behavior program not found');
  clientOr403(u, bp.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const clientEvents = all('SELECT * FROM behavior_events WHERE client_id=?', bp.client_id);
  const linkedEvents = clientEvents.filter(
    (ev) => (ev.behavior_id && Number(ev.behavior_id) === Number(bp.id)) || ev.behavior_name === bp.name
  );
  const forceDelete = Boolean((b && b.force) || (ctx && ctx.query && ctx.query.force === '1'));

  if (linkedEvents.length > 0 && !forceDelete) {
    bad(409, `Cannot permanently delete "${bp.name}" because ${linkedEvents.length} historical clinical observation(s) are linked to it. Please archive this behavior instead to protect historical clinical data.`);
  }

  // Note: Even if forceDelete is true, we NEVER delete rows from behavior_events so historical data is never erased.
  run('DELETE FROM behavior_programs WHERE id=?', bp.id);
  logAudit(u, {
    client_id: bp.client_id,
    entity_type: 'behavior_program',
    entity_id: bp.id,
    action: 'DELETE_BEHAVIOR_PROGRAM',
    details: `Deleted target behavior "${bp.name}" (${linkedEvents.length} historical events preserved)`
  });
  return { ok: true, deleted: true, id: bp.id, preservedEventsCount: linkedEvents.length };
});

function enrichBehaviorEvent(ev) {
  if (!ev) return null;
  const recordedAt = ev.recorded_at || ev.ts || new Date().toISOString();
  const observedAt = ev.observed_at || ev.ts || recordedAt;
  const startTs = ev.start_ts || '';
  const endTs = ev.end_ts || '';
  let durationSec = Number(ev.duration_sec) || 0;
  if (!durationSec && startTs && endTs) {
    const d = Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 1000);
    if (d > 0) durationSec = d;
  }
  const origVal = parse(ev.original_value_json) || {
    behavior_name: ev.behavior_name || ev.behavior || 'Target Behavior',
    measurement_type: ev.measurement_type || 'frequency',
    count: Number(ev.count) || 1,
    duration_sec: durationSec,
    latency_sec: Number(ev.latency_sec) || 0,
    irt_sec: Number(ev.irt_sec) || 0,
    start_ts: startTs,
    end_ts: endTs,
    observed_at: observedAt,
    recorded_at: recordedAt,
    intensity: ev.intensity || 'Moderate',
    notes: ev.notes || ''
  };
  const editHistory = parse(ev.edit_history_json) || [];
  return {
    ...ev,
    behavior: ev.behavior_name || ev.behavior || 'Target Behavior',
    duration_sec: durationSec,
    start_ts: startTs,
    end_ts: endTs,
    observed_at: observedAt,
    recorded_at: recordedAt,
    is_backdated: observedAt !== recordedAt,
    is_edited: editHistory.length > 0,
    original_value: origVal,
    edit_history: editHistory
  };
}

function enrichSessionEvent(se) {
  if (!se) return null;
  const recordedAt = se.recorded_at || se.end_ts || se.start_ts || new Date().toISOString();
  const observedAt = se.observed_at || se.start_ts || recordedAt;
  const origVal = parse(se.original_value_json) || {
    event_type: se.event_type,
    label: se.label,
    start_ts: se.start_ts || '',
    end_ts: se.end_ts || '',
    duration_sec: Number(se.duration_sec) || 0,
    observed_at: observedAt,
    recorded_at: recordedAt,
    notes: se.notes || ''
  };
  const editHistory = parse(se.edit_history_json) || [];
  return {
    ...se,
    ts: observedAt,
    timeline_id: `SE-${se.id}`,
    raw_id: se.id,
    raw_table: 'session_events',
    observed_at: observedAt,
    recorded_at: recordedAt,
    is_backdated: observedAt !== recordedAt,
    is_edited: editHistory.length > 0,
    original_value: origVal,
    edit_history: editHistory,
    meta: parse(se.meta_json) || {}
  };
}

function insertBehaviorEventWithTimeline(u, clientId, sessionId, b) {
  const nowIso = new Date().toISOString();
  const recordedAt = b.recorded_at || nowIso;
  const observedAt = b.observed_at || b.ts || recordedAt;
  const ts = observedAt;
  const bid = b.behavior_id || b.behavior_program_id;
  const bp = bid ? get('SELECT * FROM behavior_programs WHERE id=?', +bid) : null;
  const bName = b.behavior_name || b.behavior || (bp ? bp.name : 'Target Behavior');
  const mType = b.measurement_type || (bp ? bp.measurement_type : 'frequency');
  const countVal = b.count !== undefined ? +b.count : (b.value !== undefined && (mType === 'frequency' || mType === 'rate') ? +b.value : 1);

  let startTs = b.start_ts || '';
  let endTs = b.end_ts || '';
  let durVal = +b.duration_sec || (b.value !== undefined && mType === 'duration' ? +b.value : 0);

  if (startTs && endTs && !durVal) {
    const calc = Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 1000);
    if (calc > 0) durVal = calc;
  } else if (durVal > 0 && !startTs && !endTs) {
    endTs = observedAt;
    startTs = new Date(new Date(endTs).getTime() - durVal * 1000).toISOString();
  } else if (startTs && !endTs && durVal > 0) {
    endTs = new Date(new Date(startTs).getTime() + durVal * 1000).toISOString();
  }

  const latVal = +b.latency_sec || (b.value !== undefined && mType === 'latency' ? +b.value : 0);
  const irtVal = +b.irt_sec || (b.value !== undefined && mType === 'irt' ? +b.value : 0);
  const defVer = bp ? (Number(bp.version) || 1) : (Number(b.definition_version) || 1);
  const defSnap = bp ? (bp.definition || '') : (b.definition_snapshot || '');

  const origPayload = {
    behavior_name: bName,
    measurement_type: mType,
    count: countVal,
    duration_sec: durVal,
    latency_sec: latVal,
    irt_sec: irtVal,
    interval_total: +b.interval_total || 0,
    interval_occurred: +b.interval_occurred || 0,
    start_ts: startTs,
    end_ts: endTs,
    observed_at: observedAt,
    recorded_at: recordedAt,
    intensity: b.intensity || 'Moderate',
    setting: b.setting || 'School',
    activity: b.activity || 'Structured Tabletop',
    people_present: b.people_present || 'RBT, Peer',
    notes: b.notes || ''
  };

  const r = run('INSERT INTO behavior_events(client_id,session_id,behavior_id,behavior_name,user_id,ts,measurement_type,count,duration_sec,latency_sec,irt_sec,interval_total,interval_occurred,intensity,setting,activity,people_present,notes,definition_version,definition_snapshot,start_ts,end_ts,observed_at,recorded_at,original_value_json,edit_history_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    +clientId, sessionId ? +sessionId : null, bid ? +bid : null, bName, u.id, ts, mType,
    countVal, durVal, latVal, irtVal,
    +b.interval_total || 0, +b.interval_occurred || 0, b.intensity || 'Moderate', b.setting || 'School', b.activity || 'Structured Tabletop', b.people_present || 'RBT, Peer', b.notes || '', defVer, defSnap,
    startTs, endTs, observedAt, recordedAt, JSON.stringify(origPayload), '[]');

  const evId = Number(r.lastInsertRowid);

  if (sessionId) {
    const evtLabel = durVal > 0
      ? `${bName} (${mType}: ${durVal}s [${startTs ? startTs.slice(11, 19) : ''} -> ${endTs ? endTs.slice(11, 19) : ''}])`
      : `${bName} (${mType}: ${mType === 'latency' ? latVal + 's' : mType === 'irt' ? irtVal + 's' : '+' + countVal})`;
    run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      +sessionId, +clientId, u.id, durVal > 0 ? 'DURATION_EPISODE' : 'BEHAVIOR_EVENT', evtLabel,
      startTs || observedAt, endTs || observedAt, durVal, observedAt, recordedAt, b.notes || '',
      JSON.stringify({ behavior_event_id: evId, ...origPayload }), '[]',
      JSON.stringify({ source_table: 'behavior_events', source_id: evId, behavior_id: bid ? +bid : null, measurement_type: mType }));
  }

  const created = get('SELECT * FROM behavior_events WHERE id=?', evId);
  return {
    ...enrichBehaviorEvent(created),
    id: evId,
    definition_version: defVer
  };
}

route('POST', '/api/clients/:id/behavior-events', (u, b, p) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  return insertBehaviorEventWithTimeline(u, +p.id, b.session_id ? +b.session_id : null, b);
});

// Edit behavior event record while preserving original value and creating an audit-history entry
route('GET', '/api/behavior-events/:id', (u, b, p) => {
  const ev = get('SELECT * FROM behavior_events WHERE id=?', +p.id);
  if (!ev) bad(404, 'Behavior event not found');
  clientOr403(u, ev.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  return enrichBehaviorEvent(ev);
});

route('PUT', '/api/behavior-events/:id', (u, b, p) => {
  const ev = get('SELECT * FROM behavior_events WHERE id=?', +p.id);
  if (!ev) bad(404, 'Behavior event not found');
  clientOr403(u, ev.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const nowIso = new Date().toISOString();
  const prevEnriched = enrichBehaviorEvent(ev);
  const preservedOriginal = prevEnriched.original_value;
  const editHistory = Array.isArray(prevEnriched.edit_history) ? [...prevEnriched.edit_history] : [];

  const nextBehaviorName = b.behavior_name !== undefined ? String(b.behavior_name).trim() : ev.behavior_name;
  const nextMeasurementType = b.measurement_type !== undefined ? String(b.measurement_type).trim() : ev.measurement_type;
  const nextCount = b.count !== undefined ? +b.count : Number(ev.count) || 1;
  const nextStartTs = b.start_ts !== undefined ? String(b.start_ts) : (ev.start_ts || '');
  const nextEndTs = b.end_ts !== undefined ? String(b.end_ts) : (ev.end_ts || '');
  let nextDurationSec = b.duration_sec !== undefined ? +b.duration_sec : (Number(ev.duration_sec) || 0);
  if (nextStartTs && nextEndTs && (b.duration_sec === undefined || !nextDurationSec)) {
    const calc = Math.round((new Date(nextEndTs).getTime() - new Date(nextStartTs).getTime()) / 1000);
    if (calc > 0) nextDurationSec = calc;
  }
  const nextLatencySec = b.latency_sec !== undefined ? +b.latency_sec : (Number(ev.latency_sec) || 0);
  const nextIrtSec = b.irt_sec !== undefined ? +b.irt_sec : (Number(ev.irt_sec) || 0);
  const nextIntervalTotal = b.interval_total !== undefined ? +b.interval_total : (Number(ev.interval_total) || 0);
  const nextIntervalOccurred = b.interval_occurred !== undefined ? +b.interval_occurred : (Number(ev.interval_occurred) || 0);
  const nextObservedAt = b.observed_at !== undefined ? String(b.observed_at) : (ev.observed_at || ev.ts);
  const nextRecordedAt = ev.recorded_at || ev.ts; // recorded_at stays anchored to initial creation time
  const nextIntensity = b.intensity !== undefined ? String(b.intensity) : (ev.intensity || 'Moderate');
  const nextSetting = b.setting !== undefined ? String(b.setting) : (ev.setting || 'School');
  const nextActivity = b.activity !== undefined ? String(b.activity) : (ev.activity || 'Structured Tabletop');
  const nextNotes = b.notes !== undefined ? String(b.notes) : (ev.notes || '');

  const changes = [];
  if (nextBehaviorName !== ev.behavior_name) changes.push(`behavior_name: "${ev.behavior_name}" -> "${nextBehaviorName}"`);
  if (nextMeasurementType !== ev.measurement_type) changes.push(`measurement_type: "${ev.measurement_type}" -> "${nextMeasurementType}"`);
  if (nextCount !== Number(ev.count)) changes.push(`count: ${ev.count} -> ${nextCount}`);
  if (nextDurationSec !== Number(ev.duration_sec || 0)) changes.push(`duration_sec: ${ev.duration_sec || 0}s -> ${nextDurationSec}s`);
  if (nextLatencySec !== Number(ev.latency_sec || 0)) changes.push(`latency_sec: ${ev.latency_sec || 0}s -> ${nextLatencySec}s`);
  if (nextIrtSec !== Number(ev.irt_sec || 0)) changes.push(`irt_sec: ${ev.irt_sec || 0}s -> ${nextIrtSec}s`);
  if (nextStartTs !== (ev.start_ts || '')) changes.push(`start_ts: "${ev.start_ts || ''}" -> "${nextStartTs}"`);
  if (nextEndTs !== (ev.end_ts || '')) changes.push(`end_ts: "${ev.end_ts || ''}" -> "${nextEndTs}"`);
  if (nextObservedAt !== (ev.observed_at || ev.ts)) changes.push(`observed_at: "${ev.observed_at || ev.ts}" -> "${nextObservedAt}"`);
  if (nextIntensity !== (ev.intensity || 'Moderate')) changes.push(`intensity: "${ev.intensity}" -> "${nextIntensity}"`);
  if (nextNotes !== (ev.notes || '')) changes.push(`notes: "${ev.notes || ''}" -> "${nextNotes}"`);

  const previousSnapshot = {
    behavior_name: ev.behavior_name,
    measurement_type: ev.measurement_type,
    count: Number(ev.count) || 1,
    duration_sec: Number(ev.duration_sec) || 0,
    latency_sec: Number(ev.latency_sec) || 0,
    irt_sec: Number(ev.irt_sec) || 0,
    start_ts: ev.start_ts || '',
    end_ts: ev.end_ts || '',
    observed_at: ev.observed_at || ev.ts,
    recorded_at: nextRecordedAt,
    intensity: ev.intensity || 'Moderate',
    notes: ev.notes || ''
  };
  const updatedSnapshot = {
    behavior_name: nextBehaviorName,
    measurement_type: nextMeasurementType,
    count: nextCount,
    duration_sec: nextDurationSec,
    latency_sec: nextLatencySec,
    irt_sec: nextIrtSec,
    start_ts: nextStartTs,
    end_ts: nextEndTs,
    observed_at: nextObservedAt,
    recorded_at: nextRecordedAt,
    intensity: nextIntensity,
    notes: nextNotes
  };

  const historyEntry = {
    edited_at: nowIso,
    edited_by: u.name,
    edited_by_role: u.role,
    reason: b.edit_reason || b.reason || 'Clinical data correction',
    changes: changes.length ? changes : ['Updated behavior event record'],
    previous_value: previousSnapshot,
    new_value: updatedSnapshot
  };
  editHistory.push(historyEntry);

  run('UPDATE behavior_events SET behavior_name=?, measurement_type=?, count=?, duration_sec=?, latency_sec=?, irt_sec=?, interval_total=?, interval_occurred=?, start_ts=?, end_ts=?, observed_at=?, ts=?, intensity=?, setting=?, activity=?, notes=?, original_value_json=?, edit_history_json=? WHERE id=?',
    nextBehaviorName, nextMeasurementType, nextCount, nextDurationSec, nextLatencySec, nextIrtSec, nextIntervalTotal, nextIntervalOccurred,
    nextStartTs, nextEndTs, nextObservedAt, nextObservedAt, nextIntensity, nextSetting, nextActivity, nextNotes,
    JSON.stringify(preservedOriginal), JSON.stringify(editHistory), ev.id);

  const auditEntry = logAudit(u, {
    client_id: ev.client_id,
    session_id: ev.session_id,
    entity_type: 'behavior_event',
    entity_id: ev.id,
    action: 'EDIT_BEHAVIOR_EVENT',
    details: `Edited behavior event #${ev.id} (${nextBehaviorName}): ${historyEntry.changes.join('; ')} · Original value preserved`
  });

  const updatedEv = enrichBehaviorEvent(get('SELECT * FROM behavior_events WHERE id=?', ev.id));
  return {
    ok: true,
    ...updatedEv,
    event: updatedEv,
    original_value: updatedEv.original_value,
    edit_history: updatedEv.edit_history,
    audit_entry: auditEntry
  };
});

// Edit session timeline event (e.g. break, pause, duration episode) while preserving original value + audit history
route('PUT', '/api/session-events/:id', (u, b, p) => {
  const se = get('SELECT * FROM session_events WHERE id=?', +p.id);
  if (!se) bad(404, 'Session event not found');
  clientOr403(u, se.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');

  const nowIso = new Date().toISOString();
  const prevEnriched = enrichSessionEvent(se);
  const preservedOriginal = prevEnriched.original_value;
  const editHistory = Array.isArray(prevEnriched.edit_history) ? [...prevEnriched.edit_history] : [];

  const nextLabel = b.label !== undefined ? String(b.label) : se.label;
  const nextStartTs = b.start_ts !== undefined ? String(b.start_ts) : (se.start_ts || '');
  const nextEndTs = b.end_ts !== undefined ? String(b.end_ts) : (se.end_ts || '');
  let nextDurationSec = b.duration_sec !== undefined ? +b.duration_sec : (Number(se.duration_sec) || 0);
  if (nextStartTs && nextEndTs && (b.duration_sec === undefined || !nextDurationSec)) {
    const calc = Math.round((new Date(nextEndTs).getTime() - new Date(nextStartTs).getTime()) / 1000);
    if (calc >= 0) nextDurationSec = calc;
  }
  const nextObservedAt = b.observed_at !== undefined ? String(b.observed_at) : (se.observed_at || se.start_ts);
  const nextNotes = b.notes !== undefined ? String(b.notes) : (se.notes || '');

  const changes = [];
  if (nextLabel !== se.label) changes.push(`label: "${se.label}" -> "${nextLabel}"`);
  if (nextStartTs !== (se.start_ts || '')) changes.push(`start_ts: "${se.start_ts || ''}" -> "${nextStartTs}"`);
  if (nextEndTs !== (se.end_ts || '')) changes.push(`end_ts: "${se.end_ts || ''}" -> "${nextEndTs}"`);
  if (nextDurationSec !== Number(se.duration_sec || 0)) changes.push(`duration_sec: ${se.duration_sec || 0}s -> ${nextDurationSec}s`);
  if (nextObservedAt !== (se.observed_at || se.start_ts)) changes.push(`observed_at: "${se.observed_at || se.start_ts}" -> "${nextObservedAt}"`);
  if (nextNotes !== (se.notes || '')) changes.push(`notes: "${se.notes || ''}" -> "${nextNotes}"`);

  editHistory.push({
    edited_at: nowIso,
    edited_by: u.name,
    edited_by_role: u.role,
    reason: b.edit_reason || b.reason || 'Timeline adjustment',
    changes: changes.length ? changes : ['Updated session event'],
    previous_value: {
      label: se.label,
      start_ts: se.start_ts || '',
      end_ts: se.end_ts || '',
      duration_sec: Number(se.duration_sec) || 0,
      observed_at: se.observed_at || se.start_ts,
      notes: se.notes || ''
    },
    new_value: {
      label: nextLabel,
      start_ts: nextStartTs,
      end_ts: nextEndTs,
      duration_sec: nextDurationSec,
      observed_at: nextObservedAt,
      notes: nextNotes
    }
  });

  run('UPDATE session_events SET label=?, start_ts=?, end_ts=?, duration_sec=?, observed_at=?, notes=?, original_value_json=?, edit_history_json=? WHERE id=?',
    nextLabel, nextStartTs, nextEndTs, nextDurationSec, nextObservedAt, nextNotes,
    JSON.stringify(preservedOriginal), JSON.stringify(editHistory), se.id);

  const auditEntry = logAudit(u, {
    client_id: se.client_id,
    session_id: se.session_id,
    entity_type: 'session_event',
    entity_id: se.id,
    action: 'EDIT_SESSION_EVENT',
    details: `Edited session timeline event #${se.id} (${se.event_type}): ${changes.join('; ') || 'Updated'} · Original value preserved`
  });

  return {
    ok: true,
    event: enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', se.id)),
    audit_entry: auditEntry
  };
});

// Task Analysis & Chaining Endpoints
route('POST', '/api/clients/:id/task-analysis', (u, b, p) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const titleClean = String(b.title || '').trim();
  if (!titleClean) bad(400, 'Task analysis title required');
  const steps = Array.isArray(b.steps)
    ? b.steps.map((s) => String(s).trim()).filter(Boolean)
    : String(b.steps || '').split('\n').map((s) => s.replace(/^\d+[\.\)]\s*/, '').trim()).filter(Boolean);
  const chainingType = b.chaining_type || 'Total-Task Presentation';
  const r = run('INSERT INTO task_analyses(client_id,title,chaining_type,steps_json,logs_json,status) VALUES(?,?,?,?,?,?)',
    +p.id, titleClean, chainingType, JSON.stringify(steps), '[]', 'active');
  const tid = Number(r.lastInsertRowid);
  logAudit(u, { client_id: +p.id, entity_type: 'task_analysis', entity_id: tid, action: 'CREATE_TASK_ANALYSIS', details: `Created Task Analysis "${titleClean}" (${steps.length} steps)` });

  let linkedGoalId = null;
  if (b.also_create_goal) {
    const stepSummary = steps.map((st, idx) => `${idx + 1}. ${st}`).join(' → ');
    const gr = run(
      'INSERT INTO goals(client_id,title,baseline,target,status,domain,prompt_strategy,scoring_rule,mastery_sessions,operational_definition,onset_criteria,offset_criteria,examples,non_examples,measurement_type,secondary_measurement,data_fields_json,linked_finding_id,approved_by,approved_at,configured_prompts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      +p.id, titleClean, 20, 80, 'active', b.domain || 'Daily Living / Adaptive Skills', chainingType, 'independent_only', 3,
      `Task Analysis (${chainingType}, ${steps.length} steps): ${stepSummary}`,
      'Begins when clinician delivers initial natural or instructional cue for Step 1.',
      `Ends when learner completes Step ${steps.length} independently or clinician completes chain.`,
      `Completing task analysis steps independently in sequential order (${steps.length} steps).`,
      'Steps requiring verbal, gestural, model, or physical prompts are tracked separately.',
      'task_analysis', 'percentage_of_opportunities', JSON.stringify(['Step #', 'Step Description', 'Prompt Level (I/V/G/M/P)', '% Independent Steps']),
      null, `${u.name} (${u.role})`, new Date().toISOString(), 'I,V,G'
    );
    linkedGoalId = Number(gr.lastInsertRowid);
    logAudit(u, { client_id: +p.id, entity_type: 'goal', entity_id: linkedGoalId, action: 'CREATE_GOAL', details: `Linked Task Analysis "${titleClean}" as active Skill Acquisition Goal #${linkedGoalId}` });
  }
  return { id: tid, linked_goal_id: linkedGoalId };
});
route('PUT', '/api/task-analysis/:id', (u, b, p) => {
  const ta = get('SELECT * FROM task_analyses WHERE id=?', +p.id);
  if (!ta) bad(404, 'Task analysis not found');
  clientOr403(u, ta.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const titleClean = String(b.title !== undefined ? b.title : ta.title).trim();
  if (!titleClean) bad(400, 'Task analysis title required');
  const chainingType = b.chaining_type || ta.chaining_type || 'Total-Task Presentation';
  const steps = b.steps !== undefined
    ? (Array.isArray(b.steps) ? b.steps.map((s) => String(s).trim()).filter(Boolean) : String(b.steps || '').split('\n').map((s) => s.replace(/^\d+[\.\)]\s*/, '').trim()).filter(Boolean))
    : (parse(ta.steps_json) || []);
  run('UPDATE task_analyses SET title=?, chaining_type=?, steps_json=? WHERE id=?', titleClean, chainingType, JSON.stringify(steps), ta.id);
  logAudit(u, { client_id: ta.client_id, entity_type: 'task_analysis', entity_id: ta.id, action: 'UPDATE_TASK_ANALYSIS', details: `Updated Task Analysis "${titleClean}" (${steps.length} steps)` });
  return { ok: true, id: ta.id, title: titleClean, chaining_type: chainingType, steps };
});
route('DELETE', '/api/task-analysis/:id', (u, b, p) => {
  const ta = get('SELECT * FROM task_analyses WHERE id=?', +p.id);
  if (!ta) bad(404, 'Task analysis not found');
  clientOr403(u, ta.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  run('DELETE FROM task_analyses WHERE id=?', ta.id);
  logAudit(u, { client_id: ta.client_id, entity_type: 'task_analysis', entity_id: ta.id, action: 'DELETE_TASK_ANALYSIS', details: `Deleted Task Analysis "${ta.title}"` });
  return { ok: true, deleted: true, id: ta.id };
});
route('POST', '/api/task-analysis/:id/log', (u, b, p) => {
  const ta = get('SELECT * FROM task_analyses WHERE id=?', +p.id);
  if (!ta) bad(404, 'Task analysis not found');
  clientOr403(u, ta.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const steps = parse(ta.steps_json) || [];
  const logs = parse(ta.logs_json) || [];
  const rawResults = Array.isArray(b.results) ? b.results : null;
  const stepResults = Array.isArray(b.stepResults)
    ? b.stepResults
    : (rawResults ? rawResults.map((r) => r.status || 'I') : steps.map(() => 'I'));
  const results = rawResults || steps.map((s, idx) => ({ step: s, status: stepResults[idx] || 'I' }));
  const totalSteps = steps.length || stepResults.length || 1;
  const indepSteps = stepResults.filter((x) => x === 'I').length;
  const pct = Math.round((indepSteps / totalSteps) * 100);
  const nowIso = new Date().toISOString();
  const entry = {
    date: b.date || nowIso.slice(0, 10),
    ts: nowIso,
    session_id: b.session_id ? +b.session_id : null,
    staff: u.name,
    indepSteps,
    indepCount: indepSteps,
    totalSteps,
    pct,
    indepPct: pct,
    numDenom: `${indepSteps}/${totalSteps}`,
    durationSec: +b.durationSec || 60,
    stepResults,
    results
  };
  logs.push(entry);
  run('UPDATE task_analyses SET logs_json=? WHERE id=?', JSON.stringify(logs), ta.id);
  if (b.session_id) {
    run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      +b.session_id, ta.client_id, u.id, 'TRIAL_EVENT', `Task Analysis: ${ta.title} — ${entry.numDenom} (${pct}% Independent)`,
      nowIso, nowIso, entry.durationSec, nowIso, nowIso, '', JSON.stringify(entry), '[]',
      JSON.stringify({ source_table: 'task_analyses', source_id: ta.id, run_ts: nowIso }));
  }
  logAudit(u, { client_id: ta.client_id, session_id: b.session_id ? +b.session_id : null, entity_type: 'task_analysis', entity_id: ta.id, action: 'LOG_TASK_ANALYSIS', details: `Logged Task Analysis "${ta.title}": ${entry.numDenom} (${pct}%) independent` });
  return { ok: true, entry, ...entry };
});
route('DELETE', '/api/task-analysis/:id/log/last', (u, b, p) => {
  const ta = get('SELECT * FROM task_analyses WHERE id=?', +p.id);
  if (!ta) bad(404, 'Task analysis not found');
  clientOr403(u, ta.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const logs = parse(ta.logs_json) || [];
  const undone = logs.length ? logs.pop() : null;
  if (undone) {
    run('UPDATE task_analyses SET logs_json=? WHERE id=?', JSON.stringify(logs), ta.id);
    logAudit(u, { client_id: ta.client_id, session_id: undone.session_id || null, entity_type: 'task_analysis', entity_id: ta.id, action: 'UNDO_TASK_ANALYSIS_RUN', details: `Undid Task Analysis run for "${ta.title}" (${undone.numDenom || ''})` });
  }
  return { ok: true, undone };
});

// ABC Data collection (with extended contextual fields & automatic observed/recorded timestamps)
route('POST', '/api/clients/:id/abc', (u, b, p) => {
  clientOr403(u, p.id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (!b.behavior) bad(400, 'Behavior required');
  const nowIso = new Date().toISOString();
  const recordedAt = b.recorded_at || nowIso;
  const observedAt = b.observed_at || b.ts || recordedAt;
  const startTs = b.start_ts || '';
  const endTs = b.end_ts || '';
  let durSec = +b.duration_sec || 0;
  if (!durSec && startTs && endTs) {
    const d = Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 1000);
    if (d > 0) durSec = d;
  }
  const origVal = {
    antecedent: b.antecedent || 'Unspecified',
    behavior: b.behavior,
    consequence: b.consequence || 'Prompted replacement',
    perceived_function: b.perceived_function || 'Escape',
    duration_sec: durSec,
    start_ts: startTs,
    end_ts: endTs,
    observed_at: observedAt,
    recorded_at: recordedAt,
    intensity: b.intensity || 'Moderate',
    notes: b.notes || ''
  };
  const r = run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec,start_ts,end_ts,observed_at,recorded_at,original_value_json,edit_history_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    +p.id, b.session_id ? +b.session_id : null, u.id, observedAt, b.antecedent || 'Unspecified', b.behavior, b.consequence || 'Prompted replacement', b.perceived_function || 'Escape', b.notes || '',
    b.setting || 'School', b.activity || 'Structured Tabletop', b.people_present || 'RBT, Peer', b.intensity || 'Moderate', durSec,
    startTs, endTs, observedAt, recordedAt, JSON.stringify(origVal), '[]');
  return { id: Number(r.lastInsertRowid), observed_at: observedAt, recorded_at: recordedAt, duration_sec: durSec };
});
route('GET', '/api/clients/:id/abc', (u, b, p) => {
  clientOr403(u, p.id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  return all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', +p.id);
});

// CSV Data Export & Raw Observation Derivation (Build Spec §8 & Durriya Anwar PDF §14)
route('GET', '/api/clients/:id/export-csv', (u, b, p, ctx) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const exportType = (ctx && ctx.query && ctx.query.type) || 'trials';
  const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

  if (exportType === 'behaviors') {
    const abc = all('SELECT * FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
    const bev = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', c.id).map(enrichBehaviorEvent);
    const header = ['RecordType', 'ObservedTime', 'RecordedTime', 'StartTimestamp', 'EndTimestamp', 'Behavior', 'MeasurementType', 'Count', 'DurationSec', 'LatencySec', 'IRTSec', 'IntervalRatio', 'Intensity', 'Antecedent', 'Consequence', 'Function', 'Setting', 'Activity', 'PeoplePresent', 'Edited', 'Notes'];
    const rows = [
      ...bev.map((e) => ['Continuous/Interval', e.observed_at, e.recorded_at, e.start_ts || '', e.end_ts || '', e.behavior_name, e.measurement_type, e.count, e.duration_sec, e.latency_sec, e.irt_sec, e.interval_total ? `${e.interval_occurred}/${e.interval_total}` : 'N/A', e.intensity, '', '', '', e.setting, e.activity, e.people_present, e.is_edited ? 'Yes' : 'No', e.notes]),
      ...abc.map((a) => ['ABC Episode', a.observed_at || a.ts, a.recorded_at || a.ts, a.start_ts || '', a.end_ts || '', a.behavior, 'abc', 1, a.duration_sec || 0, 0, 0, 'N/A', a.intensity || 'Moderate', a.antecedent, a.consequence, a.perceived_function, a.setting || 'School', a.activity || 'Tabletop', a.people_present || 'RBT', 'No', a.notes])
    ];
    const csv = [header.map(csvEsc).join(','), ...rows.map((r) => r.map(csvEsc).join(','))].join('\n');
    return { filename: `${c.name}_Behavior_Observations_${getLocalDate()}.csv`, type: 'behaviors', rowCount: rows.length, csv };
  }

  // Default: Trial-by-Trial & Goal Summary Derivation Export
  const goals = all('SELECT * FROM goals WHERE client_id=?', c.id).map(goalProgress);
  const goalMap = Object.fromEntries(goals.map((g) => [g.id, g]));
  const rawTrials = all('SELECT * FROM trials ORDER BY id DESC').filter((t) => !!goalMap[t.goal_id]);
  const header = ['TrialID', 'ObservedTime', 'RecordedTime', 'SessionID', 'GoalID', 'GoalTitle', 'Domain', 'ScoringRule', 'TrialType', 'ResponseCode', 'ResponseLabel', 'GoalOverallIndependentRatio', 'GoalOverallCorrectRatio', 'Notes'];
  const rows = rawTrials.map((t) => {
    const g = goalMap[t.goal_id] || {};
    return [
      t.id,
      t.observed_at || t.ts,
      t.recorded_at || t.ts,
      t.session_id,
      t.goal_id,
      g.title || '',
      g.domain || 'DTT',
      g.scoring_rule || 'independent_only',
      t.trial_type || 'acquisition',
      t.level,
      G.LEVELS[t.level] || t.level,
      g.overallNumDenom || '0/0',
      g.overallCorrectNumDenom || '0/0',
      t.notes || ''
    ];
  });
  const csv = [header.map(csvEsc).join(','), ...rows.map((r) => r.map(csvEsc).join(','))].join('\n');
  return { filename: `${c.name}_Trial_Observations_${getLocalDate()}.csv`, type: 'trials', rowCount: rows.length, csv };
});

route('GET', '/api/clients/:id/audit-logs', (u, b, p) => {
  clientOr403(u, p.id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  return all('SELECT * FROM audit_logs WHERE client_id=? ORDER BY id DESC', +p.id);
});

// Supervision, Treatment Integrity (Fidelity) & Interobserver Agreement (IOA)
route('GET', '/api/supervision', (u) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const monthPrefix = getLocalDate().slice(0, 7);
  const uClinic = getUserClinicId(u);
  const isSuper = u.role === 'SUPER_ADMIN';
  const clinicClients = all('SELECT id,name,clinic_id FROM clients').filter((c) => isSuper || (Number(c.clinic_id) || 1) === uClinic);
  const clinicClientIds = new Set(clinicClients.map((c) => Number(c.id)));
  const clinicUsers = all('SELECT id,name,role,clinic_id FROM users').filter((usr) => isSuper || (Number(usr.clinic_id) || 1) === uClinic);
  const rbtUserIds = new Set(clinicUsers.filter((x) => x.role === 'RBT').map((x) => x.id));
  const rbtSessions = all('SELECT s.*, c.name client, u.name rbt FROM sessions s JOIN clients c ON c.id=s.client_id JOIN users u ON u.id=s.user_id WHERE s.start LIKE ?', monthPrefix + '%')
    .filter((s) => clinicClientIds.has(Number(s.client_id)) && rbtUserIds.has(s.user_id));
  const rbtDirectMinutes = rbtSessions.reduce((sum, s) => sum + (s.units ? s.units * 15 : 0), 0);
  const logs = all('SELECT s.*, c.name client, b.name bcba, r.name rbt FROM supervision_logs s JOIN clients c ON c.id=s.client_id JOIN users b ON b.id=s.bcba_id JOIN users r ON r.id=s.rbt_id ORDER BY s.id DESC')
    .filter((l) => clinicClientIds.has(Number(l.client_id)));
  const currentMonthLogs = logs.filter((l) => (l.ts || '').startsWith(monthPrefix));
  const supMinutes = currentMonthLogs.reduce((sum, l) => sum + (l.minutes || 0), 0);
  const supPct = rbtDirectMinutes > 0 ? Math.round((supMinutes / rbtDirectMinutes) * 100) : 0;
  const clientsById = Object.fromEntries(clinicClients.map((c) => [c.id, c.name]));
  const usersById = Object.fromEntries(clinicUsers.map((usr) => [usr.id, usr.name]));
  const fidelityIoaLogs = all('SELECT * FROM fidelity_ioa_logs ORDER BY id DESC')
    .filter((f) => clinicClientIds.has(Number(f.client_id)))
    .map((f) => {
    const data = parse(f.data_json) || {};
    return {
      ...f,
      client: clientsById[f.client_id] || 'Client',
      bcba: usersById[f.bcba_id] || 'BCBA',
      rbt: usersById[f.rbt_id] || 'RBT',
      ioa_method: f.ioa_method || data.ioaMethod || 'trial_by_trial',
      observer1_value: data.observer1_value ?? (Array.isArray(data.obs1) ? data.obs1.join(',') : (data.obs1 ?? '')),
      observer2_value: data.observer2_value ?? (Array.isArray(data.obs2) ? data.obs2.join(',') : (data.obs2 ?? '')),
      data
    };
  });
  return { rbtDirectMinutes, supMinutes, supPct, compliant: supPct >= 5, logs, fidelityIoaLogs, month: monthPrefix };
});
route('POST', '/api/supervision', (u, b) => {
  need(u, 'BCBA');
  if (!b.client_id || !b.rbt_id || !b.minutes) bad(400, 'Client, RBT, and minutes required');
  clientOr403(u, +b.client_id);
  const targetRbt = get('SELECT id,clinic_id FROM users WHERE id=?', +b.rbt_id);
  if (!targetRbt) bad(404, 'RBT not found');
  if (u.role !== 'SUPER_ADMIN' && (Number(targetRbt.clinic_id) || 1) !== getUserClinicId(u)) {
    bad(403, 'Not allowed to log supervision for staff outside your clinic.');
  }
  const mins = Math.max(1, Math.min(480, Math.round(Number(b.minutes))));
  const ts = b.ts || new Date().toISOString();
  run('INSERT INTO supervision_logs(client_id,bcba_id,rbt_id,session_id,ts,minutes,type,notes) VALUES(?,?,?,?,?,?,?,?)',
    +b.client_id, u.id, +b.rbt_id, b.session_id ? +b.session_id : null, ts, mins, b.type || 'Direct Observation', b.notes || '');
  return {};
});
route('POST', '/api/supervision/fidelity-ioa', (u, b) => {
  need(u, 'BCBA');
  if (!b.client_id) bad(400, 'Client required');
  clientOr403(u, +b.client_id);
  if (b.rbt_id) {
    const targetRbt = get('SELECT id,clinic_id FROM users WHERE id=?', +b.rbt_id);
    if (targetRbt && u.role !== 'SUPER_ADMIN' && (Number(targetRbt.clinic_id) || 1) !== getUserClinicId(u)) {
      bad(403, 'Not allowed to log fidelity/IOA for staff outside your clinic.');
    }
  }
  const checklist = Array.isArray(b.checklist) ? b.checklist : [];
  const fidRes = checklist.length ? G.calculateFidelity(checklist) : { pct: b.fidelity_pct !== undefined ? +b.fidelity_pct : 100, numDenom: '6/6' };
  const obs1 = Array.isArray(b.obs1) ? b.obs1 : String(b.obs1 || 'I,I,V,I,G').split(',').map((x) => x.trim()).filter(Boolean);
  const obs2 = Array.isArray(b.obs2) ? b.obs2 : String(b.obs2 || 'I,I,V,I,G').split(',').map((x) => x.trim()).filter(Boolean);
  const c1 = b.count1 !== undefined ? +b.count1 : (b.observer1_value !== undefined ? +b.observer1_value : undefined);
  const c2 = b.count2 !== undefined ? +b.count2 : (b.observer2_value !== undefined ? +b.observer2_value : undefined);
  const hasNumericCounts = c1 !== undefined && c2 !== undefined && !Array.isArray(b.obs1) && !b.obs1;
  const effectiveMethod = hasNumericCounts && (!b.ioa_method || b.ioa_method === 'trial_by_trial') ? 'total_count' : (b.ioa_method || 'trial_by_trial');
  const ioaRes = G.calculateIoa({ method: effectiveMethod, obs1, obs2, count1: c1, count2: c2 });
  const dataObj = {
    checklist,
    fidelityNumDenom: fidRes.numDenom,
    ioaMethod: b.ioa_method || ioaRes.method,
    ioaNumDenom: ioaRes.numDenom,
    observer1_value: c1,
    observer2_value: c2,
    obs1,
    obs2
  };
  const r = run('INSERT INTO fidelity_ioa_logs(client_id,session_id,bcba_id,rbt_id,ts,log_type,fidelity_pct,ioa_pct,data_json,notes) VALUES(?,?,?,?,?,?,?,?,?,?)',
    +b.client_id, b.session_id ? +b.session_id : null, u.id, +b.rbt_id || 2, new Date().toISOString(),
    b.log_type || 'both', fidRes.pct, ioaRes.pct, JSON.stringify(dataObj), b.notes || `Fidelity: ${fidRes.pct}% (${fidRes.numDenom}) · IOA: ${ioaRes.pct}% (${ioaRes.numDenom})`);
  logAudit(u, { client_id: +b.client_id, entity_type: 'fidelity_ioa', entity_id: Number(r.lastInsertRowid), action: 'LOG_FIDELITY_IOA', details: `Recorded Fidelity ${fidRes.pct}% (${fidRes.numDenom}) & IOA ${ioaRes.pct}% (${ioaRes.numDenom})` });
  return { id: Number(r.lastInsertRowid), fidelity_pct: fidRes.pct, fidelityNumDenom: fidRes.numDenom, ioa_pct: ioaRes.pct, ioaNumDenom: ioaRes.numDenom };
});

// plans
route('POST', '/api/clients/:id/plans/generate', (u, b, p) => {
  need(u, 'BCBA');
  clientOr403(u, +p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  if (!b.behavior) bad(400, 'Target behavior required');
  const data = G.generatePlan({ child: c.name, behavior: b.behavior, antecedents: b.antecedents, reinforcers: (c.reinforcers || '').split(',').map((s) => s.trim()).filter(Boolean) });
  const r = run('INSERT INTO plans(client_id,behavior,data) VALUES(?,?,?)', c.id, b.behavior, JSON.stringify(data)); return { id: Number(r.lastInsertRowid) };
});
route('PUT', '/api/plans/:id', (u, b, p) => {
  need(u, 'BCBA');
  const pl = get('SELECT * FROM plans WHERE id=?', +p.id);
  if (!pl) bad(404, 'Plan not found');
  clientOr403(u, pl.client_id);
  run('UPDATE plans SET data=?, status=\'draft\', approved_by=NULL WHERE id=?', JSON.stringify(b.data), +p.id);
  return {};
});
route('POST', '/api/plans/:id/approve', (u, b, p) => {
  need(u, 'BCBA');
  const pl = get('SELECT * FROM plans WHERE id=?', +p.id);
  if (!pl) bad(404, 'Plan not found');
  clientOr403(u, pl.client_id);
  run('UPDATE plans SET status=\'approved\', approved_by=? WHERE id=?', u.name, +p.id);
  return {};
});

// stories (UBHR Auto-Hydrated + Carol Gray 10.2 Audited + Closed-Loop Generalization Read-Logs)
route('POST', '/api/clients/:id/stories/generate', (u, b, p) => {
  need(u, 'BCBA');
  clientOr403(u, +p.id);
  const c = get('SELECT * FROM clients WHERE id=?', +p.id);
  if (!c) bad(404, 'Client not found');
  const plans = all('SELECT * FROM plans WHERE client_id=?', c.id).map((x) => ({ ...x, data: parse(x.data) }));
  const approvedBip = plans.find((pl) => pl.status === 'approved') || plans[0] || null;
  const latestAbc = get('SELECT antecedent, perceived_function FROM abc_logs WHERE client_id=? ORDER BY id DESC', c.id);
  const rawSituation = String((b && b.situation) || '').trim();
  const rawGoal = String((b && b.goal) || '').trim();
  const hasCustomGoal = Boolean(rawGoal);
  const inputs = {
    child: c.name,
    situation: rawSituation || (latestAbc && latestAbc.antecedent) || 'Daily classroom routine',
    challenge: (b && b.challenge != null) ? String(b.challenge).trim() : (c.triggers || ''),
    goal: rawGoal || (approvedBip && approvedBip.data && approvedBip.data.replacement) || '',
    interest: (b && b.interest != null && String(b.interest).trim() !== '') ? String(b.interest).trim() : (c.reinforcers || ''),
    visuals: (b && (b.visuals || b.visual_style)) || 'Illustrated Storybook',
    visual_style: (b && (b.visual_style || b.visuals)) || 'illustrated',
    story_intent: b && b.story_intent === 'applause' ? 'applause' : 'support',
    perspective: b && b.perspective === 'third' ? 'third' : 'first',
    reading_level: b && ['early', 'emerging', 'fluent'].includes(b.reading_level) ? b.reading_level : 'emerging',
    communication: (b && b.communication != null) ? b.communication : (c.communication || ''),
    sensory: (b && b.sensory != null) ? b.sensory : (c.sensory || ''),
    replacement_phrase: (b && b.replacement_phrase != null) ? b.replacement_phrase : (hasCustomGoal ? '' : ((approvedBip && approvedBip.data && approvedBip.data.replacement) || '')),
    reinforcers: c.reinforcers || '',
    setting: c.school || ''
  };
  const content = G.generateStory(inputs);
  const targetStoryId = b && b.story_id ? Number(b.story_id) : 0;

  // 1. Explicit in-place regeneration of an existing story belonging to this client
  if (targetStoryId > 0) {
    const existing = get('SELECT * FROM stories WHERE id=?', targetStoryId);
    if (!existing || Number(existing.client_id) !== Number(c.id)) bad(404, 'Story not found');
    run('UPDATE stories SET inputs=?, content=?, status=\'draft\', approved_by=NULL, token=NULL WHERE id=?', JSON.stringify(inputs), JSON.stringify(content), targetStoryId);
    return { id: targetStoryId, updated: true, content, audit: content.audit };
  }

  // 2. Deduplicate accidental double-submit of identical draft inputs (updates existing matching draft instead of spawning copies)
  const clientStories = all('SELECT * FROM stories WHERE client_id=?', c.id).sort((a, b2) => Number(b2.id) - Number(a.id));
  const latestDraft = clientStories.find((st) => st.status === 'draft');
  if (latestDraft) {
    const prevIn = parse(latestDraft.inputs) || {};
    const sameKey = (x) => JSON.stringify([
      String(x.situation || '').trim().toLowerCase(),
      String(x.challenge || '').trim().toLowerCase(),
      String(x.goal || '').trim().toLowerCase(),
      String(x.interest || '').trim().toLowerCase(),
      String(x.visual_style || 'illustrated'),
      String(x.story_intent || 'support'),
      String(x.perspective || 'first'),
      String(x.reading_level || 'emerging')
    ]);
    if (sameKey(prevIn) === sameKey(inputs)) {
      run('UPDATE stories SET inputs=?, content=? WHERE id=?', JSON.stringify(inputs), JSON.stringify(content), Number(latestDraft.id));
      return { id: Number(latestDraft.id), updated: true, deduplicated: true, content, audit: content.audit };
    }
  }

  const r = run('INSERT INTO stories(client_id,inputs,content,read_logs) VALUES(?,?,?,?)', c.id, JSON.stringify(inputs), JSON.stringify(content), '[]');
  return { id: Number(r.lastInsertRowid), updated: false, content, audit: content.audit };
});
route('DELETE', '/api/stories/:id', (u, b, p) => {
  need(u, 'BCBA');
  const st = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!st) bad(404, 'Story not found');
  clientOr403(u, st.client_id);
  run('DELETE FROM stories WHERE id=?', +p.id);
  logAudit(u, { client_id: st.client_id, entity_type: 'story', entity_id: +p.id, action: 'DELETE_SOCIAL_STORY', details: `Deleted social story #${+p.id}` });
  return { ok: true, deletedId: +p.id };
});
route('PUT', '/api/stories/:id', (u, b, p) => {
  need(u, 'BCBA');
  const st = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!st) bad(404, 'Story not found');
  clientOr403(u, st.client_id);
  const nextContent = b.content || {};
  nextContent.audit = G.auditSocialStory(nextContent);
  run('UPDATE stories SET content=?, status=\'draft\', approved_by=NULL, token=NULL WHERE id=?', JSON.stringify(nextContent), +p.id);
  return { audit: nextContent.audit };
});
route('POST', '/api/stories/:id/balance', (u, b, p) => {
  need(u, 'BCBA');
  const st = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!st) bad(404, 'Story not found');
  clientOr403(u, st.client_id);
  const balanced = G.balanceSocialStory(parse(st.content));
  run('UPDATE stories SET content=?, status=\'draft\', approved_by=NULL, token=NULL WHERE id=?', JSON.stringify(balanced), +p.id);
  return { content: balanced, audit: balanced.audit };
});
route('POST', '/api/stories/:id/read-log', (u, b, p) => {
  need(u, 'BCBA', 'RBT', 'OWNER', 'ADMIN', 'PARENT');
  const st = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!st) bad(404, 'Story not found');
  clientOr403(u, st.client_id);
  if (u.role === 'PARENT') {
    const client = PRODUCTION_MODE ? get('SELECT * FROM clients WHERE id=?', st.client_id) : null;
    if (!caregiverCanReadStory(st, client)) bad(403, 'Story not shared');
  }
  const logs = Array.isArray(parse(st.read_logs)) ? parse(st.read_logs) : [];
  const rawPct = b && b.comprehension_pct !== undefined && b.comprehension_pct !== null && b.comprehension_pct !== '' ? Math.max(0, Math.min(100, Math.round(Number(b.comprehension_pct)))) : null;
  const receptivity = ['Engaged', 'Calm', 'Neutral', 'Needed Break'].includes(b && b.receptivity) ? b.receptivity : 'Engaged';
  const entry = {
    id: 'rl_' + crypto.randomBytes(6).toString('hex'),
    ts: new Date().toISOString(),
    reader_name: u.name,
    reader_role: u.role,
    setting: String((b && b.setting) || (u.role === 'PARENT' ? 'Home' : 'Clinic')).slice(0, 40),
    comprehension_pct: rawPct,
    receptivity,
    session_id: u.role !== 'PARENT' && b && b.session_id ? Number(b.session_id) : null,
    notes: String((b && b.notes) || '').trim().slice(0, 300)
  };
  logs.push(entry);
  run('UPDATE stories SET read_logs=? WHERE id=?', JSON.stringify(logs.slice(-60)), st.id);
  logAudit(u, { client_id: st.client_id, entity_type: 'story', entity_id: st.id, action: 'LOG_STORY_READ', phi_access: 1, details: `Logged social story practice read (${entry.setting}, ${entry.receptivity}${rawPct !== null ? `, comprehension ${rawPct}%` : ''})` });
  return { ok: true, entry, readStats: hydrateStoryRecord({ ...st, read_logs: JSON.stringify(logs) }).readStats };
});
route('POST', '/api/stories/:id/approve', (u, b, p) => {
  need(u, 'BCBA');
  const st = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!st) bad(404, 'Story not found');
  clientOr403(u, st.client_id);
  run('UPDATE stories SET status=\'approved\', approved_by=? WHERE id=?', u.name, +p.id);
  return {};
});
route('POST', '/api/stories/:id/share', (u, b, p) => {
  need(u, 'BCBA'); const s = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!s) bad(404, 'Story not found');
  clientOr403(u, s.client_id);
  if (s.status === 'draft') bad(400, 'Story must be BCBA-approved before sharing');
  const expiresDays = Math.max(1, Math.min(90, Number(b && b.expires_days) || 14));
  const expiresAt = new Date(Date.now() + expiresDays * 86400e3).toISOString();
  if (PRODUCTION_MODE) {
    const client = get('SELECT * FROM clients WHERE id=?', s.client_id);
    if (!client || !client.parent_id || !client.caregiver_access_key) bad(409, 'Link a verified caregiver in the client profile before sharing.');
    const shared = run('UPDATE stories SET status=?, token=NULL, access_pin=?, expires_at=?, caregiver_access_key=? WHERE id=? AND status IN (?,?) AND content=?',
      'shared', '', expiresAt, client.caregiver_access_key, s.id, 'approved', 'shared', s.content);
    if (shared.changes !== 1) bad(409, 'The story changed. Refresh it before sharing.');
    logAudit(u, { client_id: s.client_id, entity_type: 'story', entity_id: s.id, action: 'SHARE_SOCIAL_STORY', phi_access: 1 });
    return { portal: true, expires_at: expiresAt };
  }
  const token = s.token || crypto.randomBytes(16).toString('hex');
  const accessPin = String((b && b.access_pin) || '').replace(/[^0-9A-Za-z]/g, '').slice(0, 8);
  run('UPDATE stories SET status=\'shared\', token=?, expires_at=?, access_pin=? WHERE id=?', token, expiresAt, accessPin, s.id);
  logAudit(u, { client_id: s.client_id, entity_type: 'story', entity_id: s.id, action: 'SHARE_SOCIAL_STORY', phi_access: 1, details: `Shared approved social story #${s.id} (expires ${expiresAt.slice(0, 10)}${accessPin ? ', PIN-protected' : ''})` });
  return { url: '/s/' + token, expires_at: expiresAt, pin_protected: Boolean(accessPin) };
});

route('POST', '/api/stories/:id/revoke-share', (u, _b, p) => {
  need(u, 'BCBA');
  const story = get('SELECT * FROM stories WHERE id=?', +p.id);
  if (!story) bad(404, 'Story not found');
  clientOr403(u, story.client_id);
  run('UPDATE stories SET status=?, token=NULL, access_pin=?, expires_at=? WHERE id=? AND status=?',
    'approved', '', '', story.id, 'shared');
  logAudit(u, { client_id: story.client_id, entity_type: 'story', entity_id: story.id, action: 'REVOKE_STORY_SHARE', phi_access: 1 });
  return {};
});

// ==================== RECURRING SCHEDULING & AGENCY CALENDAR ENGINE ====================
const DEFAULT_WEEKDAY_HOURS = {
  0: { enabled: false, start: '09:00', end: '15:00' }, // Sun
  1: { enabled: true, start: '08:00', end: '18:00' },  // Mon
  2: { enabled: true, start: '08:00', end: '18:00' },  // Tue
  3: { enabled: true, start: '08:00', end: '18:00' },  // Wed
  4: { enabled: true, start: '08:00', end: '18:00' },  // Thu
  5: { enabled: true, start: '08:00', end: '18:00' },  // Fri
  6: { enabled: false, start: '09:00', end: '15:00' }  // Sat
};
const DEFAULT_SCHEDULE_BUFFERS = { Clinic: 0, Center: 0, Telehealth: 0, Home: 15, School: 15, Community: 15 };

function parseTimeToMin(hhmm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hhmm || '').trim());
  if (!m) return null;
  return (Number(m[1]) * 60) + Number(m[2]);
}
function minToHhmm(totalMin) {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.round(totalMin)));
  const h = Math.floor(clamped / 60);
  const m = clamped % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}
function isoDateAddDays(isoDate, deltaDays) {
  const parts = String(isoDate || '').slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return String(isoDate || '');
  const dt = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + Number(deltaDays || 0)));
  return dt.toISOString().slice(0, 10);
}
function isoDateWeekday(isoDate) {
  const parts = String(isoDate || '').slice(0, 10).split('-').map(Number);
  if (parts.length !== 3 || parts.some(Number.isNaN)) return 1;
  return new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
}
function defaultScheduleConfig() {
  return {
    staffAvailability: {},
    holidays: [
      { id: 'hol_xmas_2026', date: '2026-12-25', label: 'Christmas Day (Agency Closed)', scope: 'agency', target_id: null, notes: 'Clinic holiday closure' },
      { id: 'hol_nyd_2027', date: '2027-01-01', label: "New Year's Day (Agency Closed)", scope: 'agency', target_id: null, notes: 'Clinic holiday closure' }
    ],
    defaultBuffers: { ...DEFAULT_SCHEDULE_BUFFERS },
    notifications: []
  };
}
function scheduleConfigMetaKey(clinicId = 1) {
  const cid = Math.max(1, Number(clinicId) || 1);
  return cid === 1 ? 'schedule_config' : `schedule_config_c${cid}`;
}
function getScheduleConfig(clinicId = 1) {
  const key = scheduleConfigMetaKey(clinicId);
  const row = get('SELECT * FROM meta WHERE key=?', key);
  const parsed = row && row.value_json ? parse(row.value_json) : null;
  const def = defaultScheduleConfig();
  if (!parsed || typeof parsed !== 'object') return def;
  return {
    staffAvailability: (parsed.staffAvailability && typeof parsed.staffAvailability === 'object') ? parsed.staffAvailability : {},
    holidays: Array.isArray(parsed.holidays) ? parsed.holidays : def.holidays,
    defaultBuffers: { ...DEFAULT_SCHEDULE_BUFFERS, ...(parsed.defaultBuffers || {}) },
    notifications: Array.isArray(parsed.notifications) ? parsed.notifications : []
  };
}
function saveScheduleConfig(cfg, clinicId = 1) {
  const key = scheduleConfigMetaKey(clinicId);
  const nowIso = new Date().toISOString();
  const payload = JSON.stringify(cfg);
  const existing = get('SELECT key FROM meta WHERE key=?', key);
  if (existing) {
    run('UPDATE meta SET value_json=?, updated_at=? WHERE key=?', payload, nowIso, key);
  } else {
    run('INSERT INTO meta(key,value_json,updated_at) VALUES(?,?,?)', key, payload, nowIso);
  }
  return cfg;
}

// ---------- Automatic Sequential Drive-Time Compensation (Gap <= 60m default · Owner/Admin/BCBA Manage · RBT Self Read-Only) ----------
const DRIVE_TIME_POLICY_VERSION = 2;
function defaultDriveTimeConfig() {
  return {
    policy_version: DRIVE_TIME_POLICY_VERSION,
    enabled: true,
    hourly_rate: 20.0,
    mileage_rate: 0.67,
    default_drive_min: 15,
    max_paid_drive_min: 45,
    max_auto_gap_min: 60,
    include_split_shift_allowance: false,
    rbt_self_view: true,
    allowed_roles: ['BCBA', 'OWNER', 'ADMIN'],
    staff_rates: {},
    overrides: {}
  };
}
function driveTimeMetaKey(clinicId) {
  return `drive_time_config_c${Math.max(1, Number(clinicId) || 1)}`;
}
function sanitizeAllowedDriveRoles(roles) {
  const safeSet = new Set(['BCBA']);
  if (Array.isArray(roles)) {
    roles.forEach((r) => {
      const up = String(r || '').toUpperCase();
      // RBTs and Parents are NEVER permitted to manage/edit drive-time rates or approvals
      if (['BCBA', 'OWNER', 'ADMIN'].includes(up)) safeSet.add(up);
    });
  }
  return Array.from(safeSet);
}
function getDriveTimeConfig(clinicId) {
  const key = driveTimeMetaKey(clinicId);
  const row = get('SELECT * FROM meta WHERE key=?', key);
  const parsed = row && row.value_json ? parse(row.value_json) : null;
  const def = defaultDriveTimeConfig();
  if (!parsed || typeof parsed !== 'object') return def;
  const isLegacyV1 = !Number.isFinite(Number(parsed.policy_version)) || Number(parsed.policy_version) < DRIVE_TIME_POLICY_VERSION;
  const rawGap = Number.isFinite(Number(parsed.max_auto_gap_min)) ? Math.max(15, Math.min(360, Number(parsed.max_auto_gap_min))) : def.max_auto_gap_min;
  return {
    policy_version: DRIVE_TIME_POLICY_VERSION,
    enabled: parsed.enabled !== false,
    hourly_rate: Number.isFinite(Number(parsed.hourly_rate)) ? Math.max(0, Number(parsed.hourly_rate)) : def.hourly_rate,
    mileage_rate: Number.isFinite(Number(parsed.mileage_rate)) ? Math.max(0, Number(parsed.mileage_rate)) : def.mileage_rate,
    default_drive_min: Number.isFinite(Number(parsed.default_drive_min)) ? Math.max(0, Math.min(180, Number(parsed.default_drive_min))) : def.default_drive_min,
    max_paid_drive_min: Number.isFinite(Number(parsed.max_paid_drive_min)) ? Math.max(5, Math.min(240, Number(parsed.max_paid_drive_min))) : def.max_paid_drive_min,
    // Migrate legacy v1 (90m gap, split-shift=true, BCBA-only) onto strict v2 sequential defaults while preserving custom rates & overrides
    max_auto_gap_min: isLegacyV1 ? Math.min(rawGap, def.max_auto_gap_min) : rawGap,
    include_split_shift_allowance: isLegacyV1 ? false : (parsed.include_split_shift_allowance === true),
    rbt_self_view: isLegacyV1 ? true : (parsed.rbt_self_view !== false),
    allowed_roles: isLegacyV1 ? def.allowed_roles.slice() : sanitizeAllowedDriveRoles(parsed.allowed_roles),
    staff_rates: (parsed.staff_rates && typeof parsed.staff_rates === 'object') ? parsed.staff_rates : {},
    overrides: (parsed.overrides && typeof parsed.overrides === 'object') ? parsed.overrides : {}
  };
}
function saveDriveTimeConfig(clinicId, cfg) {
  const key = driveTimeMetaKey(clinicId);
  const nowIso = new Date().toISOString();
  const normalized = {
    ...defaultDriveTimeConfig(),
    ...cfg,
    policy_version: DRIVE_TIME_POLICY_VERSION,
    include_split_shift_allowance: Boolean(cfg && cfg.include_split_shift_allowance === true),
    rbt_self_view: cfg && cfg.rbt_self_view !== undefined ? Boolean(cfg.rbt_self_view) : true,
    allowed_roles: sanitizeAllowedDriveRoles(cfg && cfg.allowed_roles)
  };
  const payload = JSON.stringify(normalized);
  const existing = get('SELECT key FROM meta WHERE key=?', key);
  if (existing) {
    run('UPDATE meta SET value_json=?, updated_at=? WHERE key=?', payload, nowIso, key);
  } else {
    run('INSERT INTO meta(key,value_json,updated_at) VALUES(?,?,?)', key, payload, nowIso);
  }
  return normalized;
}
function canManageDriveTime(u, cfg) {
  if (!u || !u.role) return false;
  if (u.role === 'RBT' || u.role === 'PARENT') return false;
  if (u.role === 'BCBA' || u.role === 'SUPER_ADMIN') return true;
  const allowed = sanitizeAllowedDriveRoles(cfg && cfg.allowed_roles);
  return allowed.includes(u.role);
}
function canAccessDriveTime(u, cfg) {
  if (!u || !u.role || u.role === 'PARENT') return false;
  if (canManageDriveTime(u, cfg)) return true;
  if (u.role === 'RBT' && (!cfg || cfg.rbt_self_view !== false)) return true;
  return false;
}
function requireDriveTimeAccess(u) {
  const clinicId = getUserClinicId(u);
  const cfg = getDriveTimeConfig(clinicId);
  if (!canAccessDriveTime(u, cfg)) {
    logAudit(u, { entity_type: 'drive_time_comp', action: 'ACCESS_DENIED', outcome: 'DENIED', details: `Blocked ${u.role} access to sequential drive-time compensation` });
    bad(403, 'Drive-time compensation is restricted to authorized staff.');
  }
  return { clinicId, cfg, canManage: canManageDriveTime(u, cfg) };
}
function requireDriveTimeManage(u) {
  const clinicId = getUserClinicId(u);
  const cfg = getDriveTimeConfig(clinicId);
  if (!canManageDriveTime(u, cfg)) {
    logAudit(u, { entity_type: 'drive_time_comp', action: 'ACCESS_DENIED', outcome: 'DENIED', details: `Blocked ${u.role} management write on drive-time compensation` });
    bad(403, 'Managing drive-time compensation is restricted to authorized supervisors and clinic leadership.');
  }
  return { clinicId, cfg };
}
function normLocationKey(str) {
  return String(str || '').trim().toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
}
function computeDriveTimeReport(u, opts = {}) {
  const { clinicId, cfg, canManage } = requireDriveTimeAccess(u);
  const isRbtSelfOnly = u.role === 'RBT' && !canManage;
  const today = getLocalDate();
  const monthStart = `${today.slice(0, 7)}-01`;
  const [yr, mo] = today.slice(0, 7).split('-').map(Number);
  const monthEnd = new Date(Date.UTC(yr, mo, 0)).toISOString().slice(0, 10);
  const startDate = opts.start ? String(opts.start).slice(0, 10) : monthStart;
  const endDate = opts.end ? String(opts.end).slice(0, 10) : monthEnd;
  const filterUserId = isRbtSelfOnly ? Number(u.id) : (opts.user_id ? Number(opts.user_id) : null);
  const includeAllRoles = !isRbtSelfOnly && String(opts.include_all_roles || '') === '1';
  const isSuper = u.role === 'SUPER_ADMIN';

  const rbtStaff = all('SELECT id,name,email,role,clinic_id FROM users WHERE role=\'RBT\'')
    .filter((usr) => isSuper || (Number(usr.clinic_id) || 1) === clinicId)
    .filter((usr) => !isRbtSelfOnly || Number(usr.id) === Number(u.id))
    .map((usr) => ({
      id: Number(usr.id),
      name: usr.name,
      email: usr.email,
      role: usr.role,
      custom_rate: (cfg.staff_rates && cfg.staff_rates[String(usr.id)] !== undefined && cfg.staff_rates[String(usr.id)] !== '')
        ? Number(cfg.staff_rates[String(usr.id)])
        : null
    }));

  let appts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id ORDER BY a.start')
    .filter((x) => canSeeClient(u, x.client_id));
  const enriched = enrichScheduleAppointments(u, appts).filter((a) => {
    const st = String(a.status || 'scheduled').toLowerCase();
    if (st === 'cancelled' || st === 'paused') return false;
    const d = String(a.start || '').slice(0, 10);
    if (!d || d < startDate || d > endDate) return false;
    if (!includeAllRoles && a.role !== 'RBT') return false;
    if (filterUserId && Number(a.user_id) !== filterUserId) return false;
    return true;
  });

  // Group chronologically per clinician per calendar day
  const byStaffDay = new Map();
  enriched.forEach((a) => {
    const d = String(a.start || '').slice(0, 10);
    const key = `${a.user_id}|${d}`;
    if (!byStaffDay.has(key)) byStaffDay.set(key, []);
    byStaffDay.get(key).push(a);
  });

  const segments = [];
  let skippedNonSequentialCount = 0;
  const defaultMin = Math.max(0, Number(cfg.default_drive_min) || 15);
  const maxPaid = Math.max(5, Number(cfg.max_paid_drive_min) || 45);
  const maxAutoGap = Math.max(15, Number(cfg.max_auto_gap_min) || 60);
  const mileageRate = Math.max(0, Number(cfg.mileage_rate) || 0);

  byStaffDay.forEach((dayList) => {
    dayList.sort((a, z) => {
      const aMin = parseTimeToMin(String(a.start || '').slice(11, 16)) ?? 0;
      const zMin = parseTimeToMin(String(z.start || '').slice(11, 16)) ?? 0;
      return (aMin - zMin) || (Number(a.id) - Number(z.id));
    });
    for (let i = 0; i < dayList.length - 1; i++) {
      const from = dayList[i];
      const to = dayList[i + 1];
      // Telehealth does not require inter-client driving
      if (from.setting === 'Telehealth' || to.setting === 'Telehealth') continue;

      const fromAddr = normLocationKey(from.address);
      const toAddr = normLocationKey(to.address);
      // Same physical address -> zero drive
      if (fromAddr && toAddr && fromAddr === toAddr) continue;
      // Both at Clinic without distinct addresses -> same building, zero drive
      if (!fromAddr && !toAddr && from.setting === 'Clinic' && to.setting === 'Clinic') continue;
      // Same client & same setting without distinct addresses -> no travel between sites
      if (Number(from.client_id) === Number(to.client_id) && from.setting === to.setting && (!fromAddr || !toAddr || fromAddr === toAddr)) continue;

      const fromEndMin = parseTimeToMin(String(from.end || '').slice(11, 16));
      const toStartMin = parseTimeToMin(String(to.start || '').slice(11, 16));
      if (fromEndMin === null || toStartMin === null) continue;
      const rawGap = toStartMin - fromEndMin;
      if (rawGap < -15) continue; // overlapping blocks, not sequential transit
      const gapMin = Math.max(0, rawGap);
      const schedBuffer = Math.max(Number(to.buffer_min) || 0, Number(from.buffer_min) || 0);

      let autoMinutes = 0;
      let calculationBasis = '';
      if (gapMin === 0) {
        autoMinutes = Math.min(maxPaid, schedBuffer > 0 ? schedBuffer : defaultMin);
        calculationBasis = schedBuffer > 0
          ? `Back-to-back sequential (${schedBuffer}m travel buffer)`
          : `Back-to-back sequential (${autoMinutes}m default transit)`;
      } else if (gapMin <= maxAutoGap) {
        if (gapMin <= maxPaid) {
          autoMinutes = gapMin;
          calculationBasis = `Sequential drive (${gapMin}m gap between appointments)`;
        } else {
          autoMinutes = maxPaid;
          calculationBasis = `Sequential drive capped at ${maxPaid}m (from ${gapMin}m gap)`;
        }
      } else {
        if (cfg.include_split_shift_allowance !== true) {
          skippedNonSequentialCount++;
          continue;
        }
        autoMinutes = Math.min(maxPaid, schedBuffer > 0 ? schedBuffer : defaultMin);
        calculationBasis = `Split-shift transit allowance (${autoMinutes}m · ${gapMin}m break excluded)`;
      }

      const segmentKey = `${from.user_id}:${from.id}->${to.id}`;
      const ov = (cfg.overrides && cfg.overrides[segmentKey]) || null;
      const status = (ov && ['approved', 'excluded', 'auto'].includes(ov.status)) ? ov.status : 'auto';
      const isExcluded = status === 'excluded';
      const hasOverrideMin = ov && ov.minutes !== undefined && ov.minutes !== null && ov.minutes !== '';
      const overrideMinutes = hasOverrideMin ? Math.max(0, Math.min(240, Number(ov.minutes))) : null;
      const paidMinutes = (!cfg.enabled || isExcluded) ? 0 : (overrideMinutes !== null ? overrideMinutes : autoMinutes);
      const miles = (!cfg.enabled || isExcluded) ? 0 : Math.max(0, Number(ov && ov.miles) || 0);
      const customRate = (cfg.staff_rates && cfg.staff_rates[String(from.user_id)] !== undefined && cfg.staff_rates[String(from.user_id)] !== '')
        ? Math.max(0, Number(cfg.staff_rates[String(from.user_id)]))
        : null;
      const hourlyRate = customRate !== null ? customRate : Math.max(0, Number(cfg.hourly_rate) || 0);
      const drivePay = Number(((paidMinutes / 60) * hourlyRate).toFixed(2));
      const mileagePay = Number((miles * mileageRate).toFixed(2));
      const totalPay = Number((drivePay + mileagePay).toFixed(2));

      segments.push({
        segment_key: segmentKey,
        date: String(from.start || '').slice(0, 10),
        user_id: Number(from.user_id),
        staff_name: from.staff || 'RBT',
        staff_role: from.role || 'RBT',
        from_appointment_id: Number(from.id),
        from_client: from.client || '',
        from_setting: from.setting || '',
        from_location: from.location_detail || from.setting || '',
        from_address: from.address || '',
        from_end: String(from.end || '').slice(11, 16),
        to_appointment_id: Number(to.id),
        to_client: to.client || '',
        to_setting: to.setting || '',
        to_location: to.location_detail || to.setting || '',
        to_address: to.address || '',
        to_start: String(to.start || '').slice(11, 16),
        gap_min: gapMin,
        is_sequential: gapMin <= maxAutoGap,
        auto_minutes: autoMinutes,
        override_minutes: overrideMinutes,
        paid_minutes: paidMinutes,
        calculation_basis: overrideMinutes !== null ? `Supervisor override (${overrideMinutes}m · auto was ${autoMinutes}m)` : calculationBasis,
        hourly_rate: hourlyRate,
        miles: Number(miles.toFixed(1)),
        mileage_rate: mileageRate,
        drive_pay: drivePay,
        mileage_pay: mileagePay,
        total_pay: totalPay,
        status,
        notes: (ov && ov.notes) || '',
        reviewed_by: (ov && ov.reviewed_by) || '',
        reviewed_at: (ov && ov.reviewed_at) || ''
      });
    }
  });

  segments.sort((a, z) => a.date.localeCompare(z.date) || a.from_end.localeCompare(z.from_end) || a.staff_name.localeCompare(z.staff_name));

  const staffMap = new Map();
  segments.forEach((seg) => {
    const uid = Number(seg.user_id);
    if (!staffMap.has(uid)) {
      staffMap.set(uid, {
        user_id: uid,
        staff_name: seg.staff_name,
        staff_role: seg.staff_role,
        hourly_rate: seg.hourly_rate,
        total_legs: 0,
        active_legs: 0,
        approved_legs: 0,
        excluded_legs: 0,
        total_minutes: 0,
        total_hours: 0,
        total_miles: 0,
        drive_pay: 0,
        mileage_pay: 0,
        total_compensation: 0
      });
    }
    const s = staffMap.get(uid);
    s.total_legs++;
    if (seg.status === 'excluded') {
      s.excluded_legs++;
    } else {
      s.active_legs++;
      if (seg.status === 'approved') s.approved_legs++;
      s.total_minutes += seg.paid_minutes;
      s.total_miles = Number((s.total_miles + seg.miles).toFixed(1));
      s.drive_pay = Number((s.drive_pay + seg.drive_pay).toFixed(2));
      s.mileage_pay = Number((s.mileage_pay + seg.mileage_pay).toFixed(2));
      s.total_compensation = Number((s.total_compensation + seg.total_pay).toFixed(2));
      s.total_hours = Number((s.total_minutes / 60).toFixed(2));
    }
  });

  const byStaff = Array.from(staffMap.values()).sort((a, z) => z.total_compensation - a.total_compensation || a.staff_name.localeCompare(z.staff_name));
  const totals = byStaff.reduce((acc, s) => {
    acc.totalLegs += s.total_legs;
    acc.activeLegs += s.active_legs;
    acc.approvedLegs += s.approved_legs;
    acc.excludedLegs += s.excluded_legs;
    acc.totalMinutes += s.total_minutes;
    acc.totalMiles = Number((acc.totalMiles + s.total_miles).toFixed(1));
    acc.totalDrivePay = Number((acc.totalDrivePay + s.drive_pay).toFixed(2));
    acc.totalMileagePay = Number((acc.totalMileagePay + s.mileage_pay).toFixed(2));
    acc.totalCompensation = Number((acc.totalCompensation + s.total_compensation).toFixed(2));
    return acc;
  }, {
    totalLegs: 0,
    activeLegs: 0,
    approvedLegs: 0,
    excludedLegs: 0,
    totalMinutes: 0,
    totalHours: 0,
    totalMiles: 0,
    totalDrivePay: 0,
    totalMileagePay: 0,
    totalCompensation: 0
  });
  totals.totalHours = Number((totals.totalMinutes / 60).toFixed(2));

  const safeRates = isRbtSelfOnly
    ? (cfg.staff_rates && cfg.staff_rates[String(u.id)] !== undefined ? { [String(u.id)]: cfg.staff_rates[String(u.id)] } : {})
    : cfg.staff_rates;

  return {
    canManage,
    readOnly: !canManage,
    skippedNonSequentialCount,
    settings: {
      enabled: cfg.enabled,
      hourly_rate: cfg.hourly_rate,
      mileage_rate: cfg.mileage_rate,
      default_drive_min: cfg.default_drive_min,
      max_paid_drive_min: cfg.max_paid_drive_min,
      max_auto_gap_min: cfg.max_auto_gap_min,
      include_split_shift_allowance: cfg.include_split_shift_allowance,
      rbt_self_view: cfg.rbt_self_view,
      allowed_roles: cfg.allowed_roles,
      staff_rates: safeRates
    },
    period: { start: startDate, end: endDate },
    totals,
    byStaff,
    segments,
    rbtStaff
  };
}
function getStaffAvailabilityEntry(cfg, userId) {
  const raw = (cfg && cfg.staffAvailability && cfg.staffAvailability[String(userId)]) || {};
  const workingHours = {};
  for (let d = 0; d <= 6; d++) {
    const src = (raw.workingHours && (raw.workingHours[String(d)] || raw.workingHours[d])) || DEFAULT_WEEKDAY_HOURS[d];
    workingHours[String(d)] = {
      enabled: src.enabled !== false,
      start: src.start || DEFAULT_WEEKDAY_HOURS[d].start,
      end: src.end || DEFAULT_WEEKDAY_HOURS[d].end
    };
  }
  return {
    user_id: Number(userId),
    workingHours,
    confirmedBlocks: Array.isArray(raw.confirmedBlocks) ? raw.confirmedBlocks : [],
    unavailableBlocks: Array.isArray(raw.unavailableBlocks) ? raw.unavailableBlocks : [],
    defaultBufferMin: Number.isFinite(Number(raw.defaultBufferMin)) ? Number(raw.defaultBufferMin) : null
  };
}
function pushScheduleNotification(actor, { recipient_user_ids = [], recipient_roles = ['ADMIN', 'BCBA'], type = 'SCHEDULE_UPDATE', message = '', appointment_id = null, series_id = '', client_id = null, clinic_id = null }) {
  let effClinic = clinic_id ? Number(clinic_id) : 0;
  if (!effClinic && client_id) {
    const cRow = get('SELECT clinic_id FROM clients WHERE id=?', Number(client_id));
    if (cRow && cRow.clinic_id) effClinic = Number(cRow.clinic_id);
  }
  if (!effClinic && actor) effClinic = getUserClinicId(actor) || 1;
  effClinic = Math.max(1, effClinic || 1);
  const cfg = getScheduleConfig(effClinic);
  const notif = {
    id: `ntf_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    clinic_id: effClinic,
    ts: new Date().toISOString(),
    actor_name: (actor && actor.name) || 'Scheduler',
    actor_role: (actor && actor.role) || 'ADMIN',
    recipient_user_ids: [...new Set((recipient_user_ids || []).map(Number).filter(Boolean))],
    recipient_roles: Array.isArray(recipient_roles) ? recipient_roles : ['ADMIN', 'BCBA'],
    type,
    message,
    appointment_id: appointment_id ? Number(appointment_id) : null,
    series_id: series_id || '',
    client_id: client_id ? Number(client_id) : null,
    read_by: actor && actor.id ? [Number(actor.id)] : []
  };
  cfg.notifications = [notif, ...(cfg.notifications || [])].slice(0, 80);
  saveScheduleConfig(cfg, effClinic);
  return notif;
}
function computeClientAuthSummary(clientId) {
  const auths = all('SELECT * FROM authorizations WHERE client_id=?', Number(clientId));
  const totalAuthorized = auths.reduce((s, a) => s + (Number(a.authorized) || 0), 0);
  const totalUsed = auths.reduce((s, a) => s + (Number(a.used) || 0), 0);
  const remainingUnits = Math.max(0, totalAuthorized - totalUsed);
  return {
    hasConfirmedAuth: auths.length > 0 && totalAuthorized > 0,
    totalAuthorizedUnits: totalAuthorized,
    totalUsedUnits: totalUsed,
    remainingUnits,
    authorizations: auths
  };
}
function evaluateAppointmentSafeguards(candidate, existingAppts, schedCfg, authState, excludeIdsSet = new Set()) {
  const dateStr = String(candidate.date || String(candidate.start || '').slice(0, 10)).slice(0, 10);
  const startTime = String(candidate.start_time || String(candidate.start || '').slice(11, 16) || '09:00').slice(0, 5);
  const endTime = String(candidate.end_time || String(candidate.end || '').slice(11, 16) || '12:00').slice(0, 5);
  const startMin = parseTimeToMin(startTime);
  const endMin = parseTimeToMin(endTime);
  const clientId = Number(candidate.client_id);
  const userId = Number(candidate.user_id);
  const setting = String(candidate.setting || 'Clinic');
  const bufMin = candidate.buffer_min !== undefined && candidate.buffer_min !== null && candidate.buffer_min !== ''
    ? Math.max(0, Number(candidate.buffer_min) || 0)
    : Number((schedCfg.defaultBuffers && schedCfg.defaultBuffers[setting]) ?? DEFAULT_SCHEDULE_BUFFERS[setting] ?? 0);
  const conflicts = [];
  const warnings = [];

  if (startMin === null || endMin === null || endMin <= startMin) {
    conflicts.push({ type: 'invalid_time', message: `Invalid session window (${startTime}–${endTime})` });
    return { ok: false, conflicts, warnings, units: 0, buffer_min: bufMin };
  }
  const durationMin = endMin - startMin;
  const units = G.calcUnits(durationMin);

  // 1. Holidays, clinician leave & client absences
  (schedCfg.holidays || []).forEach((h) => {
    if (String(h.date || '').slice(0, 10) !== dateStr) return;
    if (h.scope === 'agency' || !h.scope) {
      conflicts.push({ type: 'holiday', message: `Agency closure / holiday: ${h.label || dateStr}` });
    } else if (h.scope === 'clinician' && Number(h.target_id) === userId) {
      conflicts.push({ type: 'clinician_leave', message: `Clinician unavailable / leave: ${h.label || dateStr}` });
    } else if (h.scope === 'client' && Number(h.target_id) === clientId) {
      conflicts.push({ type: 'client_absence', message: `Client absence / blackout: ${h.label || dateStr}` });
    }
  });

  // 2. Clinician working hours & unavailable blocks
  const avail = getStaffAvailabilityEntry(schedCfg, userId);
  const dow = String(isoDateWeekday(dateStr));
  const dayRule = avail.workingHours[dow];
  if (dayRule && !dayRule.enabled) {
    conflicts.push({ type: 'outside_working_hours', message: `Clinician is not scheduled to work on this weekday (${dateStr})` });
  } else if (dayRule) {
    const whStart = parseTimeToMin(dayRule.start);
    const whEnd = parseTimeToMin(dayRule.end);
    if ((whStart !== null && startMin < whStart) || (whEnd !== null && endMin > whEnd)) {
      conflicts.push({ type: 'outside_working_hours', message: `Outside clinician working hours (${dayRule.start}–${dayRule.end})` });
    }
  }
  (avail.unavailableBlocks || []).forEach((ub) => {
    if (String(ub.date || '').slice(0, 10) !== dateStr) return;
    const uStart = parseTimeToMin(ub.start || '00:00');
    const uEnd = parseTimeToMin(ub.end || '23:59');
    if (uStart !== null && uEnd !== null && startMin < uEnd && uStart < endMin) {
      conflicts.push({ type: 'clinician_unavailable', message: `Clinician unavailable (${ub.start}–${ub.end}${ub.reason ? `: ${ub.reason}` : ''})` });
    }
  });

  // 3. Clinician overlap + Travel/Transition Buffer & Client overlap
  (existingAppts || []).forEach((ap) => {
    if (!ap || excludeIdsSet.has(Number(ap.id))) return;
    const st = String(ap.status || 'scheduled').toLowerCase();
    if (st === 'cancelled' || st === 'paused') return;
    if (String(ap.start || '').slice(0, 10) !== dateStr) return;
    const apStart = parseTimeToMin(String(ap.start || '').slice(11, 16));
    const apEnd = parseTimeToMin(String(ap.end || '').slice(11, 16));
    if (apStart === null || apEnd === null) return;
    const apBuf = Math.max(0, Number(ap.buffer_min) || Number((schedCfg.defaultBuffers && schedCfg.defaultBuffers[ap.setting]) || 0));
    const effBuf = Math.max(bufMin, apBuf);

    if (Number(ap.user_id) === userId) {
      if (startMin < apEnd && apStart < endMin) {
        conflicts.push({
          type: 'clinician_conflict',
          conflict_appt_id: ap.id,
          message: `Clinician already booked ${String(ap.start).slice(11, 16)}–${String(ap.end).slice(11, 16)}${ap.client ? ` with ${ap.client}` : ''}`
        });
      } else if (effBuf > 0 && (startMin - effBuf) < apEnd && (apStart - effBuf) < endMin) {
        conflicts.push({
          type: 'travel_buffer_conflict',
          conflict_appt_id: ap.id,
          message: `Violates ${effBuf}-min travel/transition buffer around ${String(ap.start).slice(11, 16)}–${String(ap.end).slice(11, 16)}${ap.setting ? ` (${ap.setting})` : ''}`
        });
      }
    }
    if (Number(ap.bcba_attending) === 1 && Number(ap.bcba_id) === userId) {
      const ovStart = parseTimeToMin(String(ap.bcba_attend_start || String(ap.start || '').slice(11, 16)));
      const ovEnd = parseTimeToMin(String(ap.bcba_attend_end || String(ap.end || '').slice(11, 16)));
      if (ovStart !== null && ovEnd !== null && startMin < ovEnd && ovStart < endMin) {
        conflicts.push({
          type: 'clinician_conflict',
          conflict_appt_id: ap.id,
          message: `BCBA already overlapping RBT supervision ${String(ap.bcba_attend_start || String(ap.start).slice(11, 16))}–${String(ap.bcba_attend_end || String(ap.end).slice(11, 16))}${ap.client ? ` with ${ap.client}` : ''}`
        });
      }
    }
    const allowSupOverlap = Boolean(candidate.supervision_overlap) && String(ap.role || '').toUpperCase() === 'RBT';
    if (!allowSupOverlap && Number(ap.client_id) === clientId && startMin < apEnd && apStart < endMin) {
      conflicts.push({
        type: 'client_conflict',
        conflict_appt_id: ap.id,
        message: `Client already has another session ${String(ap.start).slice(11, 16)}–${String(ap.end).slice(11, 16)}${ap.staff ? ` with ${ap.staff}` : ''}`
      });
    }
  });

  // 4. Authorization units safeguard (never represent unconfirmed future auth as approved)
  if (authState) {
    if (!authState.hasConfirmedAuth) {
      warnings.push({ type: 'unconfirmed_auth', message: 'No confirmed insurance authorization on file — unconfirmed future hours require payer approval.' });
    } else if ((authState.projectedUsedUnits + units) > authState.totalAuthorizedUnits) {
      warnings.push({
        type: 'auth_exceeded',
        message: `Exceeds confirmed authorization (${authState.projectedUsedUnits + units} / ${authState.totalAuthorizedUnits} approved units)`
      });
    }
  }

  return { ok: conflicts.length === 0, conflicts, warnings, units, buffer_min: bufMin };
}
function generateRecurringCandidates(b = {}, schedCfg = null) {
  const cfg = schedCfg || getScheduleConfig();
  const startDate = String(b.start_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const endDate = String(b.end_date || isoDateAddDays(startDate, 28)).slice(0, 10);
  const rawDays = Array.isArray(b.days_of_week) ? b.days_of_week.map(Number).filter((d) => d >= 0 && d <= 6) : [1, 3, 5];
  const daysSet = new Set(rawDays.length ? rawDays : [1, 3, 5]);
  const intervalWeeks = Math.max(1, Math.min(4, Number(b.interval_weeks) || 1));
  const defStart = String(b.start_time || '09:00').slice(0, 5);
  const defEnd = String(b.end_time || '12:00').slice(0, 5);
  const dayTimes = (b.day_times && typeof b.day_times === 'object') ? b.day_times : {};
  const setting = String(b.setting || b.location || 'Clinic');
  const bufferMin = b.buffer_min !== undefined && b.buffer_min !== null && b.buffer_min !== ''
    ? Math.max(0, Number(b.buffer_min) || 0)
    : Number((cfg.defaultBuffers && cfg.defaultBuffers[setting]) ?? DEFAULT_SCHEDULE_BUFFERS[setting] ?? 0);

  const items = [];
  const startParts = startDate.split('-').map(Number);
  const endParts = endDate.split('-').map(Number);
  if (startParts.length !== 3 || endParts.length !== 3) return items;
  const startUtc = Date.UTC(startParts[0], startParts[1] - 1, startParts[2]);
  const endUtc = Date.UTC(endParts[0], endParts[1] - 1, endParts[2]);
  if (Number.isNaN(startUtc) || Number.isNaN(endUtc) || endUtc < startUtc) return items;

  const totalDays = Math.min(370, Math.floor((endUtc - startUtc) / 86400e3));
  const startWeekIdx = Math.floor(startUtc / (7 * 86400e3));
  for (let offset = 0; offset <= totalDays && items.length < 260; offset++) {
    const curDate = isoDateAddDays(startDate, offset);
    const dow = isoDateWeekday(curDate);
    if (!daysSet.has(dow)) continue;
    if (intervalWeeks > 1) {
      const curUtc = startUtc + offset * 86400e3;
      const weekDiff = Math.floor(curUtc / (7 * 86400e3)) - startWeekIdx;
      if (weekDiff % intervalWeeks !== 0) continue;
    }
    const override = dayTimes[String(dow)] || dayTimes[dow] || {};
    const st = String(override.start || override.start_time || defStart).slice(0, 5);
    const en = String(override.end || override.end_time || defEnd).slice(0, 5);
    items.push({
      date: curDate,
      weekday: dow,
      start_time: st,
      end_time: en,
      start: `${curDate}T${st}`,
      end: `${curDate}T${en}`,
      client_id: Number(b.client_id),
      user_id: Number(b.user_id || b.staff_id),
      bcba_id: b.bcba_id ? Number(b.bcba_id) : null,
      setting,
      buffer_min: bufferMin
    });
  }
  return items;
}
function findBcbaSelfConflict(bcbaId, dateStr, startTime, endTime, excludeApptId, existingAppts) {
  const sMin = parseTimeToMin(startTime);
  const eMin = parseTimeToMin(endTime);
  if (!bcbaId || sMin === null || eMin === null || eMin <= sMin) return null;
  for (const ap of (existingAppts || [])) {
    if (!ap || Number(ap.id) === Number(excludeApptId)) continue;
    const st = String(ap.status || 'scheduled').toLowerCase();
    if (st === 'cancelled' || st === 'paused') continue;
    if (String(ap.start || '').slice(0, 10) !== dateStr) continue;
    if (Number(ap.user_id) === Number(bcbaId)) {
      const aS = parseTimeToMin(String(ap.start || '').slice(11, 16));
      const aE = parseTimeToMin(String(ap.end || '').slice(11, 16));
      if (aS !== null && aE !== null && sMin < aE && aS < eMin) {
        return `BCBA already has a session ${String(ap.start).slice(11, 16)}–${String(ap.end).slice(11, 16)}${ap.client ? ` with ${ap.client}` : ''}`;
      }
    }
    if (Number(ap.bcba_attending) === 1 && Number(ap.bcba_id) === Number(bcbaId)) {
      const oS = parseTimeToMin(String(ap.bcba_attend_start || String(ap.start || '').slice(11, 16)));
      const oE = parseTimeToMin(String(ap.bcba_attend_end || String(ap.end || '').slice(11, 16)));
      if (oS !== null && oE !== null && sMin < oE && oS < eMin) {
        return `BCBA already scheduled to overlap ${ap.staff || 'RBT'} (${String(ap.bcba_attend_start || String(ap.start).slice(11, 16))}–${String(ap.bcba_attend_end || String(ap.end).slice(11, 16))}${ap.client ? ` · ${ap.client}` : ''})`;
      }
    }
  }
  return null;
}

function enrichScheduleAppointments(u, rawAppts) {
  const usersMap = Object.fromEntries(all('SELECT id,name,role FROM users').map((usr) => [Number(usr.id), usr]));
  const clientsMap = Object.fromEntries(all('SELECT id,name,school,guardian,emergency,address,meeting_point FROM clients').map((c) => [Number(c.id), c]));
  return rawAppts.map((x) => {
    const sess = get('SELECT id,start,end,units,note_status,signed_by,submitted_by FROM sessions WHERE appointment_id=?', x.id) || null;
    const bcbaUser = x.bcba_id ? usersMap[Number(x.bcba_id)] : null;
    const cRec = clientsMap[Number(x.client_id)] || {};
    const st = String(x.status || 'scheduled').toLowerCase();
    const derivedStatus = st === 'cancelled'
      ? 'cancelled'
      : st === 'paused'
        ? 'paused'
        : (sess && sess.end ? 'completed' : (sess ? 'active' : 'scheduled'));
    const settingStr = x.setting || 'Clinic';
    const effAddress = String(x.address || cRec.address || '').trim();
    const effLocationDetail = String(x.location_detail || (settingStr === 'School' && cRec.school ? cRec.school : '')).trim();
    const effMeetingPoint = String(x.meeting_point || cRec.meeting_point || '').trim();
    const isBcbaAttending = Number(x.bcba_attending) === 1 && Boolean(x.bcba_id);
    const apStartHm = String(x.start || '').slice(11, 16) || '09:00';
    const apEndHm = String(x.end || '').slice(11, 16) || '12:00';
    return {
      ...x,
      client: x.client || cRec.name || '',
      status: st,
      derived_status: derivedStatus,
      bcba_id: x.bcba_id ? Number(x.bcba_id) : null,
      bcba_name: x.bcba_name || (bcbaUser ? bcbaUser.name : ''),
      bcba_attending: isBcbaAttending,
      bcba_attend_start: isBcbaAttending ? (String(x.bcba_attend_start || apStartHm).slice(0, 5)) : '',
      bcba_attend_end: isBcbaAttending ? (String(x.bcba_attend_end || apEndHm).slice(0, 5)) : '',
      bcba_attend_mode: isBcbaAttending ? (x.bcba_attend_mode || 'In-Person') : '',
      bcba_attend_note: isBcbaAttending ? (x.bcba_attend_note || '') : '',
      bcba_confirmed_at: isBcbaAttending ? (x.bcba_confirmed_at || '') : '',
      series_id: x.series_id || '',
      series_meta: parse(x.series_meta_json) || null,
      buffer_min: Number(x.buffer_min) || 0,
      address: effAddress,
      location_detail: effLocationDetail,
      meeting_point: effMeetingPoint,
      client_guardian: cRec.guardian || '',
      client_emergency: cRec.emergency || '',
      notes: x.notes || '',
      session: sess
    };
  });
}

// schedule
route('GET', '/api/schedule', (u, b, p, ctx) => {
  const q = (ctx && ctx.query) || {};
  let a = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id ORDER BY a.start');
  a = a.filter((x) => canSeeClient(u, x.client_id));
  if (u.role === 'RBT' && !q.all_staff) {
    a = a.filter((x) => Number(x.user_id) === Number(u.id));
  }
  if (q.user_id) a = a.filter((x) => Number(x.user_id) === Number(q.user_id));
  if (q.client_id) a = a.filter((x) => Number(x.client_id) === Number(q.client_id));
  if (q.start) a = a.filter((x) => String(x.start || '').slice(0, 10) >= String(q.start).slice(0, 10));
  if (q.end) a = a.filter((x) => String(x.start || '').slice(0, 10) <= String(q.end).slice(0, 10));
  return enrichScheduleAppointments(u, a);
});

route('GET', '/api/schedule/bundle', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const uClinic = getUserClinicId(u);
  const isSuper = u.role === 'SUPER_ADMIN';
  const canManageAgency = ['BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role);
  let appts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id ORDER BY a.start')
    .filter((x) => canSeeClient(u, x.client_id));
  if (u.role === 'RBT') {
    appts = appts.filter((x) => Number(x.user_id) === Number(u.id));
  }
  const enriched = enrichScheduleAppointments(u, appts);
  const staff = all('SELECT id,name,email,role,clinic_id,status FROM users WHERE role IN (\'RBT\',\'BCBA\',\'ADMIN\',\'OWNER\')')
    .filter((usr) => String(usr.status || 'active') !== 'disabled' && (isSuper || (Number(usr.clinic_id) || 1) === uClinic))
    .map(({ id, name, email, role, clinic_id }) => ({ id, name, email, role, clinic_id: Number(clinic_id) || 1 }));
  const clients = all('SELECT id,name,diagnosis,school,guardian,emergency,address,meeting_point,insurance,communication,clinic_id FROM clients')
    .filter((c) => canSeeClient(u, c.id));
  const cfg = getScheduleConfig(uClinic);
  const staffAvailability = {};
  staff.forEach((st) => {
    staffAvailability[String(st.id)] = getStaffAvailabilityEntry(cfg, st.id);
  });
  const myNotifications = (cfg.notifications || []).filter((n) => {
    if (!isSuper && Number(n.clinic_id || 1) !== uClinic) return false;
    const readBy = Array.isArray(n.read_by) ? n.read_by.map(Number) : [];
    const forMe = (n.recipient_user_ids || []).map(Number).includes(Number(u.id)) ||
      (canManageAgency && (n.recipient_roles || []).includes(u.role));
    return forMe && !readBy.includes(Number(u.id));
  }).slice(0, 15);
  const scopedHolidays = (cfg.holidays || []).filter((h) => isSuper || !h.clinic_id || Number(h.clinic_id) === uClinic);
  const authSummaryByClient = {};
  clients.forEach((c) => {
    authSummaryByClient[String(c.id)] = computeClientAuthSummary(c.id);
  });
  const driveCfg = getDriveTimeConfig(uClinic);
  const canViewDriveTime = canAccessDriveTime(u, driveCfg);
  const canManageDrive = canManageDriveTime(u, driveCfg);
  let driveSegments = [];
  if (canViewDriveTime) {
    const apptDates = enriched.map((a) => String(a.start || '').slice(0, 10)).filter(Boolean).sort();
    const dtStart = apptDates.length ? apptDates[0] : undefined;
    const dtEnd = apptDates.length ? apptDates[apptDates.length - 1] : undefined;
    const dtReport = computeDriveTimeReport(u, { start: dtStart, end: dtEnd });
    driveSegments = dtReport.segments || [];
  }
  return {
    appointments: enriched,
    staff,
    clients,
    config: {
      staffAvailability,
      holidays: scopedHolidays,
      defaultBuffers: cfg.defaultBuffers || DEFAULT_SCHEDULE_BUFFERS
    },
    notifications: myNotifications,
    authSummaryByClient,
    canManageAgency,
    canViewDriveTime,
    canManageDriveTime: canManageDrive,
    driveTimeConfig: canViewDriveTime ? {
      enabled: driveCfg.enabled,
      max_auto_gap_min: driveCfg.max_auto_gap_min,
      max_paid_drive_min: driveCfg.max_paid_drive_min,
      hourly_rate: driveCfg.hourly_rate,
      mileage_rate: driveCfg.mileage_rate,
      include_split_shift_allowance: driveCfg.include_split_shift_allowance,
      rbt_self_view: driveCfg.rbt_self_view
    } : null,
    driveSegments
  };
});

route('GET', '/api/appointments/:id/details', (u, b, p) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const raw = get('SELECT * FROM appointments WHERE id=?', +p.id);
  if (!raw) bad(404, 'Appointment not found');
  clientOr403(u, raw.client_id);
  const client = get('SELECT * FROM clients WHERE id=?', raw.client_id);
  const assignedStaff = get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', raw.user_id);
  const assignedStaffRow = assignedStaff ? getOrCreateStaffProfileRow(assignedStaff) : null;
  const effSupId = raw.bcba_id || (assignedStaffRow && assignedStaffRow.supervising_bcba_id) || null;
  const supervisingBcba = effSupId ? get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', effSupId) : null;
  const apptClinic = (client && Number(client.clinic_id)) || getUserClinicId(u) || 1;
  const assignedStaffProfile = assignedStaff ? hydrateStaffProfile(u, assignedStaff, { includeAudit: false, includeDocuments: false, asOfDate: String(raw.start || '').slice(0, 10) }) : null;
  const supervisingBcbaProfile = supervisingBcba ? hydrateStaffProfile(u, supervisingBcba, { includeAudit: false, includeDocuments: false, asOfDate: String(raw.start || '').slice(0, 10) }) : null;
  const serviceCode = (raw.role === 'BCBA' || (assignedStaff && assignedStaff.role === 'BCBA')) ? '97155' : '97153';
  const compatibility = assignedStaff ? evaluateAssignmentCompatibility({
    clientId: raw.client_id,
    staffId: raw.user_id,
    bcbaId: effSupId,
    serviceDate: String(raw.start || '').slice(0, 10),
    startTime: String(raw.start || '').slice(11, 16) || '09:00',
    endTime: String(raw.end || '').slice(11, 16) || '12:00',
    setting: raw.setting || 'Clinic',
    serviceCode,
    clinicId: apptClinic,
    excludeApptIds: new Set([Number(raw.id)])
  }) : null;
  const enriched = enrichScheduleAppointments(u, [{
    ...raw,
    client: (client && client.name) || '',
    staff: (assignedStaff && assignedStaff.name) || ''
  }])[0];
  const activeGoals = all('SELECT id,title,domain,status,target,baseline FROM goals WHERE client_id=? AND status IN (\'active\',\'revised\')', raw.client_id);
  const approvedPlans = all('SELECT id,behavior,status,approved_by FROM plans WHERE client_id=? AND status=\'approved\'', raw.client_id);
  const authSummary = computeClientAuthSummary(raw.client_id);
  let seriesSummary = null;
  if (raw.series_id) {
    const seriesRows = all('SELECT id,start,end,status,user_id FROM appointments WHERE series_id=? ORDER BY start', raw.series_id);
    const activeCount = seriesRows.filter((r) => String(r.status || 'scheduled') !== 'cancelled').length;
    const pausedCount = seriesRows.filter((r) => String(r.status || 'scheduled') === 'paused').length;
    seriesSummary = {
      series_id: raw.series_id,
      total_occurrences: seriesRows.length,
      active_occurrences: activeCount,
      paused_occurrences: pausedCount,
      first_date: seriesRows[0] ? String(seriesRows[0].start).slice(0, 10) : '',
      last_date: seriesRows[seriesRows.length - 1] ? String(seriesRows[seriesRows.length - 1].start).slice(0, 10) : '',
      meta: parse(raw.series_meta_json) || {}
    };
  }
  return {
    appointment: enriched,
    client,
    assignedStaff: assignedStaff ? { id: assignedStaff.id, name: assignedStaff.name, email: assignedStaff.email, role: assignedStaff.role } : null,
    supervisingBcba: supervisingBcba ? { id: supervisingBcba.id, name: supervisingBcba.name, email: supervisingBcba.email, role: supervisingBcba.role } : null,
    assignedStaffProfile: assignedStaffProfile ? {
      user_id: assignedStaffProfile.user_id,
      name: assignedStaffProfile.name,
      role: assignedStaffProfile.role,
      job_title: assignedStaffProfile.job_title,
      credential_type: assignedStaffProfile.credential_type,
      cert_expiration_date: assignedStaffProfile.cert_expiration_date,
      compliance_status: assignedStaffProfile.compliance_status,
      compliance_label: assignedStaffProfile.compliance_label,
      payer_compliance: assignedStaffProfile.payer_compliance,
      supervision_requirement_pct: assignedStaffProfile.supervision_requirement_pct,
      supervision_requirement_note: assignedStaffProfile.supervision_requirement_note,
      supervision_mtd: assignedStaffProfile.supervision_mtd,
      can_view_profile: u.role !== 'RBT' || Number(u.id) === Number(assignedStaffProfile.user_id)
    } : null,
    supervisingBcbaProfile: supervisingBcbaProfile ? {
      user_id: supervisingBcbaProfile.user_id,
      name: supervisingBcbaProfile.name,
      role: supervisingBcbaProfile.role,
      job_title: supervisingBcbaProfile.job_title,
      credential_type: supervisingBcbaProfile.credential_type,
      cert_expiration_date: supervisingBcbaProfile.cert_expiration_date,
      compliance_status: supervisingBcbaProfile.compliance_status,
      compliance_label: supervisingBcbaProfile.compliance_label,
      can_view_profile: u.role !== 'RBT'
    } : null,
    serviceCode,
    compatibility,
    session: enriched.session,
    activeGoals,
    approvedPlans,
    authSummary,
    seriesSummary,
    canManageAgency: ['BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)
  };
});

route('POST', '/api/appointments', (u, b) => {
  // RBTs have read-only schedule access; only BCBAs, Practice Owners, and Administrators may book or modify schedules
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  assertClinicBaaExecuted(u, getUserClinicId(u));
  const today = new Date().toISOString().slice(0, 10);
  const rawDate = (b.date && String(b.date).slice(0, 10)) || (b.start && String(b.start).slice(0, 10)) || today;
  const rawStartTime = (b.start_time && String(b.start_time).slice(0, 5)) || (b.start && String(b.start).includes('T') ? String(b.start).split('T')[1].slice(0, 5) : '09:00');
  const rawEndTime = (b.end_time && String(b.end_time).slice(0, 5)) || (b.end && String(b.end).includes('T') ? String(b.end).split('T')[1].slice(0, 5) : '12:00');

  let startVal = b.start && String(b.start).includes('T') ? String(b.start).slice(0, 16) : `${rawDate}T${rawStartTime || '09:00'}`;
  let endVal = b.end && String(b.end).includes('T') ? String(b.end).slice(0, 16) : `${rawDate}T${rawEndTime || '12:00'}`;
  if (endVal.slice(0, 10) !== startVal.slice(0, 10)) {
    endVal = `${startVal.slice(0, 10)}T${endVal.slice(11, 16) || '12:00'}`;
  }
  if (endVal <= startVal) {
    endVal = `${startVal.slice(0, 10)}T12:00`;
    if (endVal <= startVal) endVal = `${startVal.slice(0, 10)}T17:00`;
  }

  const uClinic = getUserClinicId(u);
  const staffUid = b.user_id || b.staff_id || u.id;
  const clientId = +(b.client_id || 0);
  if (!clientId && !b.client_name) bad(400, 'Client is required');

  let clientRow = clientId ? get('SELECT * FROM clients WHERE id=?', clientId) : null;
  if (!clientRow && b.client_name) {
    if (u.role === 'RBT') bad(403, 'RBTs cannot create new client records directly.');
    const cr = run('INSERT INTO clients(name,dob,diagnosis,guardian,school,emergency,insurance,reinforcers,sensory,triggers,communication,crisis_plan,clinic_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
      String(b.client_name).trim(), '', 'Autism Spectrum Disorder', '', 'Clinic', '', '', '', '', '', 'Vocal', '', uClinic);
    clientRow = get('SELECT * FROM clients WHERE id=?', Number(cr.lastInsertRowid));
  }
  if (!clientRow) bad(404, 'Client not found');
  const effClientId = clientRow.id;
  // SECURITY: Enforce strict tenant & caseload access BEFORE creating appointment or modifying assignments
  clientOr403(u, effClientId);

  let staff = get('SELECT * FROM users WHERE id=?', +staffUid);
  if (staff && u.role !== 'SUPER_ADMIN' && (Number(staff.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to schedule staff from another clinic.');
  }
  if (!staff) {
    staff = get('SELECT * FROM users WHERE id=?', u.id) || { id: u.id, name: u.name, role: u.role, clinic_id: uClinic };
  }
  const settingVal = b.setting || b.location || 'Clinic';
  const cfg = getScheduleConfig(uClinic);
  const bufferMin = b.buffer_min !== undefined && b.buffer_min !== null && b.buffer_min !== ''
    ? Math.max(0, Number(b.buffer_min) || 0)
    : Number((cfg.defaultBuffers && cfg.defaultBuffers[settingVal]) ?? DEFAULT_SCHEDULE_BUFFERS[settingVal] ?? 0);
  const bcbaId = b.bcba_id ? +b.bcba_id : null;
  if (bcbaId) {
    const bcbaRow = get('SELECT id,clinic_id FROM users WHERE id=?', bcbaId);
    if (bcbaRow && u.role !== 'SUPER_ADMIN' && (Number(bcbaRow.clinic_id) || 1) !== uClinic) {
      bad(403, 'Not allowed to assign a supervising BCBA from another clinic.');
    }
  }
  const addressVal = String(b.address !== undefined ? b.address : ((clientRow && clientRow.address) || '')).trim();
  const locationDetailVal = String(b.location_detail !== undefined ? b.location_detail : (settingVal === 'School' && clientRow && clientRow.school ? clientRow.school : '')).trim();
  const meetingPointVal = String(b.meeting_point !== undefined ? b.meeting_point : ((clientRow && clientRow.meeting_point) || '')).trim();
  const notesVal = String(b.notes || '');

  // Optional strict conflict check (used by the new Google-Calendar booking modal; preserves legacy single-POST behavior when false)
  let safeguard = null;
  if (b.strict_conflicts) {
    const existingAppts = all('SELECT a.*, c.name client, c.clinic_id, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id')
      .filter((a) => u.role === 'SUPER_ADMIN' || (Number(a.clinic_id) || 1) === uClinic);
    const authSum = computeClientAuthSummary(effClientId);
    safeguard = evaluateAppointmentSafeguards(
      { client_id: effClientId, user_id: staff.id, date: startVal.slice(0, 10), start_time: startVal.slice(11, 16), end_time: endVal.slice(11, 16), setting: settingVal, buffer_min: bufferMin, supervision_overlap: Boolean(b.supervision_overlap || (staff.role === 'BCBA' && b.allow_rbt_overlap)) },
      existingAppts,
      cfg,
      { ...authSum, projectedUsedUnits: authSum.totalUsedUnits }
    );
    if (!safeguard.ok && !b.force_book) {
      bad(409, `Scheduling conflict: ${safeguard.conflicts.map((c) => c.message).join('; ')}`);
    }
  }

  const compatibility = evaluateAssignmentCompatibility({
    clientId: effClientId,
    staffId: staff.id,
    bcbaId,
    serviceDate: startVal.slice(0, 10),
    startTime: startVal.slice(11, 16),
    endTime: endVal.slice(11, 16),
    setting: settingVal,
    serviceCode: staff.role === 'BCBA' ? '97155' : '97153',
    clinicId: uClinic
  });
  if (compatibility.hardStops.length && !b.force_book) {
    bad(409, `Assignment compatibility hard stop: ${compatibility.hardStops.map((h) => h.message).join('; ')}`);
  }
  if (compatibility.hardStops.length && b.force_book) {
    logAudit(u, {
      client_id: effClientId,
      entity_type: 'staff_profile',
      entity_id: staff.id,
      action: 'ASSIGNMENT_COMPATIBILITY_OVERRIDE',
      details: `Overrode compatibility hard stop(s) booking ${staff.name} on ${startVal.slice(0, 10)}: ${compatibility.hardStops.map((h) => h.message).join('; ')}`
    });
  }

  const nowIso = new Date().toISOString();
  const r = run('INSERT INTO appointments(client_id,user_id,start,end,role,setting,bcba_id,status,series_id,series_meta_json,buffer_min,address,location_detail,meeting_point,notes,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    effClientId, staff.id, startVal, endVal, staff.role, settingVal, bcbaId, 'scheduled', b.series_id || '', '{}', bufferMin, addressVal, locationDetailVal, meetingPointVal, notesVal, u.name, nowIso, u.name, nowIso);
  const apptId = Number(r.lastInsertRowid);
  // Only clinical supervisors/admins auto-assign staff to a client caseload; RBTs can only book for already-assigned clients
  if (u.role !== 'RBT' && !get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', effClientId, staff.id)) {
    run('INSERT INTO assignments VALUES(?,?)', effClientId, staff.id);
  }

  logAudit(u, { client_id: effClientId, entity_type: 'appointment', entity_id: apptId, action: 'CREATE_APPOINTMENT', details: `Scheduled ${(clientRow && clientRow.name) || 'Client'} with ${staff.name} on ${startVal}–${endVal.slice(11, 16)} (${settingVal}${addressVal ? ` · ${addressVal}` : ''})` });
  if (Number(staff.id) !== Number(u.id)) {
    pushScheduleNotification(u, {
      recipient_user_ids: [staff.id, bcbaId].filter(Boolean),
      type: 'APPOINTMENT_CREATED',
      message: `New appointment: ${(clientRow && clientRow.name) || 'Client'} on ${startVal.slice(0, 10)} (${startVal.slice(11, 16)}–${endVal.slice(11, 16)}, ${settingVal})`,
      appointment_id: apptId,
      client_id: effClientId
    });
  }

  let startedSessionId = null;
  let startedSessionView = null;
  if (b.start_now) {
    const sr = run('INSERT INTO sessions(appointment_id,client_id,user_id,start) VALUES(?,?,?,?)', apptId, effClientId, u.id, nowIso);
    startedSessionId = Number(sr.lastInsertRowid);
    const origStart = { event_type: 'SESSION_START', label: 'Session Started', start_ts: nowIso, observed_at: nowIso, recorded_at: nowIso };
    run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      startedSessionId, effClientId, u.id, 'SESSION_START', `Session Started (${settingVal})`, nowIso, nowIso, 0, nowIso, nowIso, '', JSON.stringify(origStart), '[]', JSON.stringify({ appointment_id: apptId, setting: settingVal }));
    startedSessionView = sessionView(u, startedSessionId);
  }

  return {
    id: apptId,
    client_id: effClientId,
    client: (clientRow && clientRow.name) || b.client_name || '',
    user_id: staff.id,
    staff: staff.name,
    bcba_id: bcbaId,
    role: staff.role,
    start: startVal,
    end: endVal,
    setting: settingVal,
    address: addressVal,
    location_detail: locationDetailVal,
    meeting_point: meetingPointVal,
    buffer_min: bufferMin,
    status: 'scheduled',
    warnings: safeguard ? safeguard.warnings : [],
    compatibility,
    session_id: startedSessionId,
    session_view: startedSessionView
  };
});

route('POST', '/api/schedule/recurring/preview', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const clientId = +(b.client_id || 0);
  const userId = +(b.user_id || b.staff_id || 0);
  if (!clientId || !userId) bad(400, 'Client and assigned clinician are required');
  clientOr403(u, clientId);
  const cfg = getScheduleConfig(getUserClinicId(u));
  const candidates = generateRecurringCandidates({ ...b, client_id: clientId, user_id: userId }, cfg);
  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
  const authBase = computeClientAuthSummary(clientId);
  let cumulativeUnits = authBase.totalUsedUnits;
  const occurrences = candidates.map((cand) => {
    const res = evaluateAppointmentSafeguards(
      cand,
      existingAppts,
      cfg,
      { ...authBase, projectedUsedUnits: cumulativeUnits }
    );
    if (res.ok) cumulativeUnits += res.units;
    return {
      ...cand,
      ok: res.ok,
      units: res.units,
      conflicts: res.conflicts,
      warnings: res.warnings
    };
  });
  const cleanCount = occurrences.filter((o) => o.ok).length;
  const conflictCount = occurrences.length - cleanCount;
  const warningCount = occurrences.filter((o) => o.warnings.length > 0).length;
  const totalProjectedUnits = occurrences.filter((o) => o.ok).reduce((s, o) => s + o.units, 0);
  return {
    totalOccurrences: occurrences.length,
    cleanCount,
    conflictCount,
    warningCount,
    totalProjectedUnits,
    authSummary: {
      ...authBase,
      projectedTotalAfterSeries: authBase.totalUsedUnits + totalProjectedUnits,
      exceedsApproved: authBase.hasConfirmedAuth && (authBase.totalUsedUnits + totalProjectedUnits > authBase.totalAuthorizedUnits)
    },
    occurrences
  };
});

route('POST', '/api/schedule/recurring', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  assertClinicBaaExecuted(u, getUserClinicId(u));
  const clientId = +(b.client_id || 0);
  const userId = +(b.user_id || b.staff_id || 0);
  if (!clientId || !userId) bad(400, 'Client and assigned clinician are required');
  clientOr403(u, clientId);
  const clientRow = get('SELECT * FROM clients WHERE id=?', clientId);
  const staff = get('SELECT * FROM users WHERE id=?', userId);
  if (!clientRow || !staff) bad(404, 'Client or clinician not found');
  if (u.role !== 'SUPER_ADMIN' && (Number(staff.clinic_id) || 1) !== getUserClinicId(u)) {
    bad(403, 'Not allowed to schedule staff from another clinic.');
  }

  const cfg = getScheduleConfig(getUserClinicId(u));
  const candidates = generateRecurringCandidates({ ...b, client_id: clientId, user_id: userId }, cfg);
  if (!candidates.length) bad(400, 'No appointment dates matched the selected days and date range');

  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
  const authBase = computeClientAuthSummary(clientId);
  const skipConflicts = b.skip_conflicts !== false;
  const seriesId = b.series_id || `ser_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const bcbaId = b.bcba_id ? +b.bcba_id : null;
  const settingStr = String(b.setting || b.location || 'Clinic');
  const addressVal = String(b.address !== undefined ? b.address : (clientRow.address || '')).trim();
  const locationDetailVal = String(b.location_detail !== undefined ? b.location_detail : (settingStr === 'School' && clientRow.school ? clientRow.school : '')).trim();
  const meetingPointVal = String(b.meeting_point !== undefined ? b.meeting_point : (clientRow.meeting_point || '')).trim();
  const notesVal = String(b.notes || '');
  const nowIso = new Date().toISOString();
  const seriesMeta = {
    days_of_week: Array.isArray(b.days_of_week) ? b.days_of_week.map(Number) : [1, 3, 5],
    start_time: String(b.start_time || '09:00').slice(0, 5),
    end_time: String(b.end_time || '12:00').slice(0, 5),
    day_times: (b.day_times && typeof b.day_times === 'object') ? b.day_times : {},
    start_date: String(b.start_date || candidates[0].date).slice(0, 10),
    end_date: String(b.end_date || candidates[candidates.length - 1].date).slice(0, 10),
    interval_weeks: Math.max(1, Math.min(4, Number(b.interval_weeks) || 1)),
    setting: settingStr,
    address: addressVal,
    location_detail: locationDetailVal,
    meeting_point: meetingPointVal,
    buffer_min: Number(candidates[0].buffer_min) || 0,
    bcba_id: bcbaId
  };

  let cumulativeUnits = authBase.totalUsedUnits;
  const created = [];
  const skipped = [];
  const authWarnings = [];

  candidates.forEach((cand) => {
    const res = evaluateAppointmentSafeguards(cand, existingAppts, cfg, { ...authBase, projectedUsedUnits: cumulativeUnits });
    if (!res.ok && skipConflicts && !b.force_book_conflicts) {
      skipped.push({ date: cand.date, start: cand.start, end: cand.end, conflicts: res.conflicts });
      return;
    }
    if (!res.ok && !skipConflicts && !b.force_book_conflicts) {
      bad(409, `Recurring conflict on ${cand.date}: ${res.conflicts.map((c) => c.message).join('; ')}`);
    }
    if (res.warnings.length) authWarnings.push({ date: cand.date, warnings: res.warnings });
    cumulativeUnits += res.units;
    const ins = run('INSERT INTO appointments(client_id,user_id,start,end,role,setting,bcba_id,status,series_id,series_meta_json,buffer_min,address,location_detail,meeting_point,notes,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      clientId, staff.id, cand.start, cand.end, staff.role, cand.setting, bcbaId, 'scheduled', seriesId, JSON.stringify(seriesMeta), cand.buffer_min, addressVal, locationDetailVal, meetingPointVal, notesVal, u.name, nowIso, u.name, nowIso);
    const newId = Number(ins.lastInsertRowid);
    const rowObj = { id: newId, client_id: clientId, user_id: staff.id, start: cand.start, end: cand.end, role: staff.role, setting: cand.setting, bcba_id: bcbaId, status: 'scheduled', series_id: seriesId, buffer_min: cand.buffer_min, address: addressVal, location_detail: locationDetailVal, meeting_point: meetingPointVal, client: clientRow.name, staff: staff.name };
    created.push(rowObj);
    existingAppts.push(rowObj);
  });

  if (!created.length) {
    bad(409, `All ${skipped.length} occurrences had scheduling conflicts. Review conflicts or choose another clinician/window.`);
  }
  if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', clientId, staff.id)) {
    run('INSERT INTO assignments VALUES(?,?)', clientId, staff.id);
  }
  logAudit(u, { client_id: clientId, entity_type: 'appointment_series', entity_id: created[0].id, action: 'CREATE_RECURRING_SERIES', details: `Published recurring series ${seriesId} for ${clientRow.name} with ${staff.name}: ${created.length} appointments booked (${skipped.length} conflicts skipped), ${seriesMeta.start_date} to ${seriesMeta.end_date}` });
  pushScheduleNotification(u, {
    recipient_user_ids: [staff.id, bcbaId].filter(Boolean),
    type: 'RECURRING_SERIES_CREATED',
    message: `Recurring schedule added: ${clientRow.name} (${created.length} sessions, ${seriesMeta.start_date} → ${seriesMeta.end_date}, ${seriesMeta.setting})`,
    appointment_id: created[0].id,
    series_id: seriesId,
    client_id: clientId
  });

  return {
    ok: true,
    series_id: seriesId,
    created_count: created.length,
    skipped_count: skipped.length,
    created,
    skipped,
    auth_warnings_count: authWarnings.length,
    series_meta: seriesMeta
  };
});

route('PUT', '/api/appointments/:id', (u, b, p) => {
  // RBTs cannot modify or reschedule appointments; only BCBAs, Practice Owners, and Administrators may edit schedules
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const ex = get('SELECT * FROM appointments WHERE id=?', +p.id);
  if (!ex) bad(404, 'Appointment not found');
  clientOr403(u, ex.client_id);

  const scope = String(b.scope || 'single').toLowerCase(); // 'single' | 'following' | 'all'
  let targets = [ex];
  if (ex.series_id && scope === 'following') {
    targets = all('SELECT * FROM appointments WHERE series_id=? ORDER BY start', ex.series_id)
      .filter((row) => String(row.start || '') >= String(ex.start || ''));
  } else if (ex.series_id && scope === 'all') {
    targets = all('SELECT * FROM appointments WHERE series_id=? ORDER BY start', ex.series_id);
  }

  const newUserId = b.user_id ? +b.user_id : ex.user_id;
  const staff = get('SELECT * FROM users WHERE id=?', newUserId) || { id: ex.user_id, role: ex.role, name: '' };
  const newBcbaId = b.bcba_id !== undefined ? (b.bcba_id ? +b.bcba_id : null) : (ex.bcba_id || null);
  const newSetting = b.setting || ex.setting;
  const newStatus = b.status ? String(b.status).toLowerCase() : (ex.status || 'scheduled');
  const newBuffer = b.buffer_min !== undefined && b.buffer_min !== '' ? Math.max(0, Number(b.buffer_min) || 0) : (Number(ex.buffer_min) || 0);
  const newAddress = b.address !== undefined ? String(b.address).trim() : (ex.address || '');
  const newLocationDetail = b.location_detail !== undefined ? String(b.location_detail).trim() : (ex.location_detail || '');
  const newMeetingPoint = b.meeting_point !== undefined ? String(b.meeting_point).trim() : (ex.meeting_point || '');
  const newNotes = b.notes !== undefined ? String(b.notes) : (ex.notes || '');
  const reqStartTime = b.start_time ? String(b.start_time).slice(0, 5) : (b.start && String(b.start).includes('T') ? String(b.start).slice(11, 16) : null);
  const reqEndTime = b.end_time ? String(b.end_time).slice(0, 5) : (b.end && String(b.end).includes('T') ? String(b.end).slice(11, 16) : null);
  const reqSingleDate = (scope === 'single' && (b.date || (b.start && String(b.start).slice(0, 10))))
    ? String(b.date || String(b.start).slice(0, 10)).slice(0, 10)
    : null;

  const nowIso = new Date().toISOString();
  const cfg = getScheduleConfig(getUserClinicId(u));
  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
  const excludeSet = new Set(targets.map((t) => Number(t.id)));
  const conflictsFound = [];

  if (b.strict_conflicts && newStatus === 'scheduled') {
    targets.forEach((t) => {
      const d = (scope === 'single' && reqSingleDate) ? reqSingleDate : String(t.start || '').slice(0, 10);
      const stT = reqStartTime || String(t.start || '').slice(11, 16) || '09:00';
      const enT = reqEndTime || String(t.end || '').slice(11, 16) || '12:00';
      const check = evaluateAppointmentSafeguards(
        {
          client_id: t.client_id,
          user_id: staff.id,
          date: d,
          start_time: stT,
          end_time: enT,
          setting: newSetting,
          buffer_min: newBuffer,
          supervision_overlap: Boolean(b.supervision_overlap || (staff.role === 'BCBA' && b.allow_rbt_overlap))
        },
        existingAppts,
        cfg,
        null,
        excludeSet
      );
      if (!check.ok) conflictsFound.push({ id: t.id, date: d, conflicts: check.conflicts });
    });
    if (conflictsFound.length && !b.force_book) {
      bad(409, `Update conflict on ${conflictsFound[0].date}: ${conflictsFound[0].conflicts.map((c) => c.message).join('; ')}`);
    }
  }

  let compatibility = null;
  if (newStatus === 'scheduled' && targets.length) {
    const firstT = targets[0];
    const checkDate = (scope === 'single' && reqSingleDate) ? reqSingleDate : String(firstT.start || '').slice(0, 10);
    const checkSt = reqStartTime || String(firstT.start || '').slice(11, 16) || '09:00';
    const checkEn = reqEndTime || String(firstT.end || '').slice(11, 16) || '12:00';
    compatibility = evaluateAssignmentCompatibility({
      clientId: ex.client_id,
      staffId: staff.id,
      bcbaId: newBcbaId,
      serviceDate: checkDate,
      startTime: checkSt,
      endTime: checkEn,
      setting: newSetting,
      serviceCode: staff.role === 'BCBA' ? '97155' : '97153',
      clinicId: getUserClinicId(u),
      excludeApptIds: excludeSet
    });
    if (compatibility.hardStops.length && !b.force_book) {
      bad(409, `Assignment compatibility hard stop: ${compatibility.hardStops.map((h) => h.message).join('; ')}`);
    }
    if (compatibility.hardStops.length && b.force_book) {
      logAudit(u, {
        client_id: ex.client_id,
        entity_type: 'staff_profile',
        entity_id: staff.id,
        action: 'ASSIGNMENT_COMPATIBILITY_OVERRIDE',
        details: `Overrode compatibility hard stop(s) updating appt #${ex.id} for ${staff.name}: ${compatibility.hardStops.map((h) => h.message).join('; ')}`
      });
    }
  }

  let updatedCount = 0;
  let primaryStart = ex.start;
  let primaryEnd = ex.end;
  targets.forEach((t) => {
    const tDate = (scope === 'single' && reqSingleDate) ? reqSingleDate : String(t.start || '').slice(0, 10);
    const stTime = reqStartTime || String(t.start || '').slice(11, 16) || '09:00';
    const enTime = reqEndTime || String(t.end || '').slice(11, 16) || '12:00';
    const startVal = (scope === 'single' && b.start && !b.start_time && !b.date) ? b.start : `${tDate}T${stTime}`;
    const endVal = (scope === 'single' && b.end && !b.end_time && !b.date) ? b.end : `${tDate}T${enTime}`;
    run('UPDATE appointments SET user_id=?, bcba_id=?, start=?, end=?, role=?, setting=?, status=?, buffer_min=?, address=?, location_detail=?, meeting_point=?, notes=?, updated_by=?, updated_at=? WHERE id=?',
      staff.id, newBcbaId, startVal, endVal, staff.role, newSetting, newStatus, newBuffer, newAddress, newLocationDetail, newMeetingPoint, newNotes, u.name, nowIso, t.id);
    if (Number(t.id) === Number(ex.id)) {
      primaryStart = startVal;
      primaryEnd = endVal;
    }
    updatedCount++;
  });

  if (staff.role === 'RBT' && !get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', ex.client_id, staff.id)) {
    run('INSERT INTO assignments VALUES(?,?)', ex.client_id, staff.id);
  }
  const clientRow = get('SELECT name FROM clients WHERE id=?', ex.client_id);
  logAudit(u, { client_id: ex.client_id, entity_type: 'appointment', entity_id: ex.id, action: 'UPDATE_APPOINTMENT', details: `Updated ${updatedCount} appointment(s) (scope=${scope}, status=${newStatus}, staff=${staff.name}, setting=${newSetting})` });
  pushScheduleNotification(u, {
    recipient_user_ids: [ex.user_id, staff.id, newBcbaId].filter(Boolean),
    type: newStatus === 'cancelled' ? 'APPOINTMENT_CANCELLED' : (newStatus === 'paused' ? 'SERIES_PAUSED' : 'APPOINTMENT_UPDATED'),
    message: `Schedule updated (${scope}): ${(clientRow && clientRow.name) || 'Client'} — ${updatedCount} occurrence${updatedCount === 1 ? '' : 's'} (${newStatus}, ${staff.name})`,
    appointment_id: ex.id,
    series_id: ex.series_id || '',
    client_id: ex.client_id
  });

  return {
    id: +p.id,
    scope,
    updated_count: updatedCount,
    user_id: staff.id,
    staff: staff.name,
    bcba_id: newBcbaId,
    role: staff.role,
    start: primaryStart,
    end: primaryEnd,
    setting: newSetting,
    address: newAddress,
    location_detail: newLocationDetail,
    meeting_point: newMeetingPoint,
    status: newStatus,
    buffer_min: newBuffer,
    compatibility
  };
});

route('POST', '/api/appointments/:id/extend', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const ex = get('SELECT * FROM appointments WHERE id=?', +p.id);
  if (!ex) bad(404, 'Appointment not found');
  clientOr403(u, ex.client_id);
  const seriesId = ex.series_id || `ser_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
  const seriesRows = ex.series_id ? all('SELECT * FROM appointments WHERE series_id=? ORDER BY start', ex.series_id) : [ex];
  const lastRow = seriesRows[seriesRows.length - 1] || ex;
  const lastDate = String(lastRow.start || '').slice(0, 10);
  const meta = parse(ex.series_meta_json) || {};
  const extendMonths = Math.max(1, Math.min(12, Number(b.extend_months) || 1));
  const newStartDate = isoDateAddDays(lastDate, 1);
  const newEndDate = b.new_end_date ? String(b.new_end_date).slice(0, 10) : isoDateAddDays(lastDate, extendMonths * 30);
  const daysOfWeek = Array.isArray(meta.days_of_week) && meta.days_of_week.length ? meta.days_of_week : [isoDateWeekday(lastDate)];
  const cfg = getScheduleConfig(getUserClinicId(u));
  const candidates = generateRecurringCandidates({
    client_id: ex.client_id,
    user_id: lastRow.user_id,
    bcba_id: lastRow.bcba_id,
    days_of_week: daysOfWeek,
    start_time: String(lastRow.start || '').slice(11, 16) || meta.start_time || '09:00',
    end_time: String(lastRow.end || '').slice(11, 16) || meta.end_time || '12:00',
    day_times: meta.day_times || {},
    start_date: newStartDate,
    end_date: newEndDate,
    interval_weeks: meta.interval_weeks || 1,
    setting: lastRow.setting || meta.setting || 'Clinic',
    buffer_min: lastRow.buffer_min
  }, cfg);
  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
  const nowIso = new Date().toISOString();
  const updatedMeta = { ...meta, days_of_week: daysOfWeek, end_date: newEndDate };
  if (!ex.series_id) {
    run('UPDATE appointments SET series_id=?, series_meta_json=? WHERE id=?', seriesId, JSON.stringify(updatedMeta), ex.id);
  }
  const created = [];
  const skipped = [];
  candidates.forEach((cand) => {
    const res = evaluateAppointmentSafeguards(cand, existingAppts, cfg, null);
    if (!res.ok) {
      skipped.push({ date: cand.date, conflicts: res.conflicts });
      return;
    }
    const ins = run('INSERT INTO appointments(client_id,user_id,start,end,role,setting,bcba_id,status,series_id,series_meta_json,buffer_min,address,location_detail,meeting_point,notes,created_by,created_at,updated_by,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      ex.client_id, lastRow.user_id, cand.start, cand.end, lastRow.role, cand.setting, lastRow.bcba_id || null, 'scheduled', seriesId, JSON.stringify(updatedMeta), cand.buffer_min, lastRow.address || meta.address || '', lastRow.location_detail || meta.location_detail || '', lastRow.meeting_point || meta.meeting_point || '', lastRow.notes || '', u.name, nowIso, u.name, nowIso);
    const obj = { id: Number(ins.lastInsertRowid), client_id: ex.client_id, user_id: lastRow.user_id, start: cand.start, end: cand.end, setting: cand.setting, status: 'scheduled', series_id: seriesId };
    created.push(obj);
    existingAppts.push(obj);
  });
  logAudit(u, { client_id: ex.client_id, entity_type: 'appointment_series', entity_id: ex.id, action: 'EXTEND_RECURRING_SERIES', details: `Extended series ${seriesId} through ${newEndDate}: +${created.length} appointments (${skipped.length} conflicts skipped)` });
  pushScheduleNotification(u, {
    recipient_user_ids: [lastRow.user_id, lastRow.bcba_id].filter(Boolean),
    type: 'SERIES_EXTENDED',
    message: `Recurring schedule extended through ${newEndDate} (+${created.length} sessions added)`,
    appointment_id: ex.id,
    series_id: seriesId,
    client_id: ex.client_id
  });
  return { ok: true, series_id: seriesId, extended_through: newEndDate, created_count: created.length, skipped_count: skipped.length, created, skipped };
});

route('DELETE', '/api/appointments/:id', (u, b, p, ctx) => {
  // RBTs cannot remove or cancel appointments; only BCBAs, Practice Owners, and Administrators may delete scheduled items
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const ex = get('SELECT * FROM appointments WHERE id=?', +p.id);
  if (!ex) return { deleted: true, deleted_count: 0 };
  clientOr403(u, ex.client_id);
  const scope = String((ctx && ctx.query && ctx.query.scope) || (b && b.scope) || 'single').toLowerCase();
  let targets = [ex];
  if (ex.series_id && scope === 'following') {
    targets = all('SELECT * FROM appointments WHERE series_id=? ORDER BY start', ex.series_id)
      .filter((row) => String(row.start || '') >= String(ex.start || ''));
  } else if (ex.series_id && scope === 'all') {
    targets = all('SELECT * FROM appointments WHERE series_id=? ORDER BY start', ex.series_id);
  }
  const signedMatch = targets.find((t) => {
    const s = get('SELECT id,note_status FROM sessions WHERE appointment_id=?', t.id);
    return s && s.note_status === 'signed';
  });
  if (signedMatch) {
    bad(400, 'Cannot delete an appointment linked to a BCBA-signed billable session. Mark it cancelled or contact an Administrator.');
  }
  if (u.role === 'RBT') {
    if (scope !== 'single') {
      bad(403, 'Only a BCBA or Administrator can delete a recurring appointment series.');
    }
    const isOwnAppt = Number(ex.user_id) === Number(u.id) || (ex.created_by && String(ex.created_by) === String(u.name));
    if (!isOwnAppt) {
      bad(403, 'RBTs may only delete their own scheduled appointments.');
    }
  }
  targets.forEach((t) => run('DELETE FROM appointments WHERE id=?', t.id));
  logAudit(u, { client_id: ex.client_id, entity_type: 'appointment', entity_id: ex.id, action: 'DELETE_APPOINTMENT', details: `Deleted ${targets.length} appointment(s) (scope=${scope})` });
  pushScheduleNotification(u, {
    recipient_user_ids: [ex.user_id, ex.bcba_id].filter(Boolean),
    type: 'APPOINTMENT_CANCELLED',
    message: `Removed ${targets.length} scheduled appointment${targets.length === 1 ? '' : 's'} (${scope})`,
    appointment_id: ex.id,
    series_id: ex.series_id || '',
    client_id: ex.client_id
  });
  return { deleted: true, scope, deleted_count: targets.length };
});

// BCBA Supervision Overlap Attendance on RBT Appointments (Single & Multi-Day Picker)
route('PUT', '/api/appointments/:id/bcba-attendance', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const ex = get('SELECT * FROM appointments WHERE id=?', +p.id);
  if (!ex) bad(404, 'Appointment not found');
  clientOr403(u, ex.client_id);
  const attending = b.attending !== undefined ? Boolean(b.attending) : true;
  const nowIso = new Date().toISOString();
  const clientRow = get('SELECT id,name FROM clients WHERE id=?', ex.client_id);
  const clientName = (clientRow && clientRow.name) || 'Client';
  const apDate = String(ex.start || '').slice(0, 10);
  const apStart = String(ex.start || '').slice(11, 16) || '09:00';
  const apEnd = String(ex.end || '').slice(11, 16) || '12:00';
  const apStartMin = parseTimeToMin(apStart) ?? 540;
  const apEndMin = parseTimeToMin(apEnd) ?? 720;

  if (!attending) {
    run(
      'UPDATE appointments SET bcba_attending=0, bcba_attend_start=\'\', bcba_attend_end=\'\', bcba_attend_note=\'\', bcba_confirmed_at=\'\', updated_by=?, updated_at=? WHERE id=?',
      u.name, nowIso, ex.id
    );
    logAudit(u, { client_id: ex.client_id, entity_type: 'appointment', entity_id: ex.id, action: 'BCBA_ATTENDANCE_REMOVED', details: `Removed BCBA supervision overlap on ${clientName} (${apDate})` });
    pushScheduleNotification(u, {
      recipient_user_ids: [ex.user_id].filter(Boolean),
      recipient_roles: [],
      type: 'BCBA_SUPERVISION_REMOVED',
      message: `${u.name} cancelled supervision overlap for ${clientName} on ${apDate} (${apStart}–${apEnd})`,
      appointment_id: ex.id,
      series_id: ex.series_id || '',
      client_id: ex.client_id
    });
    const refreshed = enrichScheduleAppointments(u, [get('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id WHERE a.id=?', ex.id)])[0];
    return { ok: true, appointment: refreshed };
  }

  let bcbaId = b.bcba_id ? Number(b.bcba_id) : (u.role === 'BCBA' ? Number(u.id) : Number(ex.bcba_id || 0));
  let bcbaUser = bcbaId ? get('SELECT id,name,role,clinic_id FROM users WHERE id=?', bcbaId) : null;
  if (!bcbaUser) {
    const uClinic = getUserClinicId(u);
    bcbaUser = all('SELECT id,name,role,clinic_id FROM users WHERE role=\'BCBA\'')
      .find((usr) => u.role === 'SUPER_ADMIN' || (Number(usr.clinic_id) || 1) === uClinic) || u;
  }
  if (u.role !== 'SUPER_ADMIN' && bcbaUser.clinic_id && (Number(bcbaUser.clinic_id) || 1) !== getUserClinicId(u)) {
    bad(403, 'Cannot assign a BCBA from another clinic');
  }

  const rawStart = String(b.start_time || b.bcba_attend_start || apStart).slice(0, 5);
  const rawEnd = String(b.end_time || b.bcba_attend_end || apEnd).slice(0, 5);
  let ovStartMin = parseTimeToMin(rawStart);
  let ovEndMin = parseTimeToMin(rawEnd);
  if (ovStartMin === null || ovEndMin === null) bad(400, 'Valid BCBA overlap start and end times are required');
  ovStartMin = Math.max(apStartMin, ovStartMin);
  ovEndMin = Math.min(apEndMin, ovEndMin);
  if (ovEndMin <= ovStartMin) bad(400, `BCBA overlap window must fall inside the RBT session (${apStart}–${apEnd})`);
  const effStart = minToHhmm(ovStartMin);
  const effEnd = minToHhmm(ovEndMin);
  const mode = ['In-Person', 'Telehealth'].includes(b.mode || b.bcba_attend_mode) ? (b.mode || b.bcba_attend_mode) : 'In-Person';
  const note = String(b.note !== undefined ? b.note : (b.bcba_attend_note || '')).trim().slice(0, 300);

  if (!b.force_overlap) {
    const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
    const conflictMsg = findBcbaSelfConflict(bcbaUser.id, apDate, effStart, effEnd, ex.id, existingAppts);
    if (conflictMsg) bad(409, `BCBA schedule conflict on ${apDate}: ${conflictMsg}`);
  }

  run(
    'UPDATE appointments SET bcba_id=?, bcba_attending=1, bcba_attend_start=?, bcba_attend_end=?, bcba_attend_mode=?, bcba_attend_note=?, bcba_confirmed_at=?, updated_by=?, updated_at=? WHERE id=?',
    bcbaUser.id, effStart, effEnd, mode, note, nowIso, u.name, nowIso, ex.id
  );
  logAudit(u, { client_id: ex.client_id, entity_type: 'appointment', entity_id: ex.id, action: 'BCBA_ATTENDANCE_CONFIRMED', details: `${bcbaUser.name} scheduled to overlap RBT session for ${clientName} on ${apDate} (${effStart}–${effEnd} · ${mode})` });
  pushScheduleNotification(u, {
    recipient_user_ids: [ex.user_id].filter(Boolean),
    recipient_roles: [],
    type: 'BCBA_SUPERVISION_ATTENDING',
    message: `👩‍⚕️ ${bcbaUser.name} will attend & overlap your session with ${clientName} on ${apDate} (${effStart}–${effEnd} · ${mode})${note ? ` — "${note}"` : ''}`,
    appointment_id: ex.id,
    series_id: ex.series_id || '',
    client_id: ex.client_id
  });
  const refreshed = enrichScheduleAppointments(u, [get('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id WHERE a.id=?', ex.id)])[0];
  return { ok: true, appointment: refreshed };
});

route('POST', '/api/schedule/bcba-attendance/bulk', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const selections = Array.isArray(b && b.selections) ? b.selections : [];
  if (!selections.length) bad(400, 'At least one appointment selection is required');
  const nowIso = new Date().toISOString();
  const uClinic = getUserClinicId(u);
  let bcbaId = b.bcba_id ? Number(b.bcba_id) : (u.role === 'BCBA' ? Number(u.id) : 0);
  let bcbaUser = bcbaId ? get('SELECT id,name,role,clinic_id FROM users WHERE id=?', bcbaId) : null;
  if (!bcbaUser) {
    bcbaUser = all('SELECT id,name,role,clinic_id FROM users WHERE role=\'BCBA\'')
      .find((usr) => u.role === 'SUPER_ADMIN' || (Number(usr.clinic_id) || 1) === uClinic) || u;
  }
  if (u.role !== 'SUPER_ADMIN' && bcbaUser.clinic_id && (Number(bcbaUser.clinic_id) || 1) !== uClinic) {
    bad(403, 'Cannot assign a BCBA from another clinic');
  }

  const defaultMode = ['In-Person', 'Telehealth'].includes(b.mode) ? b.mode : 'In-Person';
  const defaultNote = String(b.note || '').trim().slice(0, 300);
  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');
  const confirmed = [];
  const removed = [];
  const skipped = [];
  const notifyByRbt = new Map();

  for (const item of selections) {
    const apptId = Number(item && item.appointment_id);
    if (!apptId) continue;
    const ex = get('SELECT * FROM appointments WHERE id=?', apptId);
    if (!ex) continue;
    clientOr403(u, ex.client_id);
    const clientRow = get('SELECT id,name FROM clients WHERE id=?', ex.client_id);
    const clientName = (clientRow && clientRow.name) || 'Client';
    const apDate = String(ex.start || '').slice(0, 10);
    const apStart = String(ex.start || '').slice(11, 16) || '09:00';
    const apEnd = String(ex.end || '').slice(11, 16) || '12:00';
    const apStartMin = parseTimeToMin(apStart) ?? 540;
    const apEndMin = parseTimeToMin(apEnd) ?? 720;

    if (!item.attending) {
      if (Number(ex.bcba_attending) === 1) {
        run(
          'UPDATE appointments SET bcba_attending=0, bcba_attend_start=\'\', bcba_attend_end=\'\', bcba_attend_note=\'\', bcba_confirmed_at=\'\', updated_by=?, updated_at=? WHERE id=?',
          u.name, nowIso, ex.id
        );
        const idx = existingAppts.findIndex((a) => Number(a.id) === Number(ex.id));
        if (idx >= 0) existingAppts[idx].bcba_attending = 0;
        removed.push({ id: ex.id, date: apDate, client: clientName });
        const key = Number(ex.user_id);
        if (!notifyByRbt.has(key)) notifyByRbt.set(key, { added: [], removed: [], sampleApptId: ex.id, clientId: ex.client_id });
        notifyByRbt.get(key).removed.push(`${clientName} (${apDate})`);
      }
      continue;
    }

    const rawStart = String(item.start_time || apStart).slice(0, 5);
    const rawEnd = String(item.end_time || apEnd).slice(0, 5);
    let ovStartMin = Math.max(apStartMin, parseTimeToMin(rawStart) ?? apStartMin);
    let ovEndMin = Math.min(apEndMin, parseTimeToMin(rawEnd) ?? apEndMin);
    if (ovEndMin <= ovStartMin) {
      ovStartMin = apStartMin;
      ovEndMin = apEndMin;
    }
    const effStart = minToHhmm(ovStartMin);
    const effEnd = minToHhmm(ovEndMin);
    const mode = ['In-Person', 'Telehealth'].includes(item.mode) ? item.mode : defaultMode;
    const note = item.note !== undefined ? String(item.note).trim().slice(0, 300) : defaultNote;

    if (!b.force_overlap) {
      const conflictMsg = findBcbaSelfConflict(bcbaUser.id, apDate, effStart, effEnd, ex.id, existingAppts);
      if (conflictMsg) {
        skipped.push({ id: ex.id, date: apDate, client: clientName, reason: conflictMsg });
        continue;
      }
    }

    run(
      'UPDATE appointments SET bcba_id=?, bcba_attending=1, bcba_attend_start=?, bcba_attend_end=?, bcba_attend_mode=?, bcba_attend_note=?, bcba_confirmed_at=?, updated_by=?, updated_at=? WHERE id=?',
      bcbaUser.id, effStart, effEnd, mode, note, nowIso, u.name, nowIso, ex.id
    );
    const idx = existingAppts.findIndex((a) => Number(a.id) === Number(ex.id));
    if (idx >= 0) {
      existingAppts[idx].bcba_id = bcbaUser.id;
      existingAppts[idx].bcba_attending = 1;
      existingAppts[idx].bcba_attend_start = effStart;
      existingAppts[idx].bcba_attend_end = effEnd;
    }
    confirmed.push({ id: ex.id, date: apDate, client: clientName, start: effStart, end: effEnd, mode });
    const key = Number(ex.user_id);
    if (!notifyByRbt.has(key)) notifyByRbt.set(key, { added: [], removed: [], sampleApptId: ex.id, clientId: ex.client_id });
    notifyByRbt.get(key).added.push(`${clientName} on ${apDate} (${effStart}–${effEnd})`);
  }

  notifyByRbt.forEach((info, rbtUserId) => {
    if (info.added.length) {
      pushScheduleNotification(u, {
        recipient_user_ids: [rbtUserId],
        recipient_roles: [],
        type: 'BCBA_SUPERVISION_ATTENDING',
        message: `👩‍⚕️ ${bcbaUser.name} scheduled supervision overlap on ${info.added.length} session${info.added.length === 1 ? '' : 's'}: ${info.added.slice(0, 3).join(', ')}${info.added.length > 3 ? ` +${info.added.length - 3} more` : ''}`,
        appointment_id: info.sampleApptId,
        client_id: info.clientId
      });
    }
    if (info.removed.length) {
      pushScheduleNotification(u, {
        recipient_user_ids: [rbtUserId],
        recipient_roles: [],
        type: 'BCBA_SUPERVISION_REMOVED',
        message: `${bcbaUser.name} removed supervision overlap on ${info.removed.length} session${info.removed.length === 1 ? '' : 's'}: ${info.removed.slice(0, 3).join(', ')}`,
        appointment_id: info.sampleApptId,
        client_id: info.clientId
      });
    }
  });

  logAudit(u, { entity_type: 'appointment_supervision', action: 'BCBA_ATTENDANCE_BULK', details: `${bcbaUser.name} updated supervision overlap schedule: ${confirmed.length} confirmed, ${removed.length} removed, ${skipped.length} conflicts skipped` });
  return {
    ok: true,
    bcba_id: bcbaUser.id,
    bcba_name: bcbaUser.name,
    confirmed_count: confirmed.length,
    removed_count: removed.length,
    skipped_count: skipped.length,
    confirmed,
    removed,
    skipped
  };
});

route('POST', '/api/schedule/find-availability', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const isSuper = u.role === 'SUPER_ADMIN';
  const clientId = +(b.client_id || 1);
  const daysOfWeek = Array.isArray(b.days_of_week) && b.days_of_week.length ? b.days_of_week.map(Number) : [1, 3, 5];
  const winStartMin = parseTimeToMin(b.window_start || '08:00') ?? 480;
  const winEndMin = parseTimeToMin(b.window_end || '17:00') ?? 1020;
  const durationMin = Math.max(30, Math.min(480, Number(b.duration_min) || 120));
  const startDate = String(b.start_date || new Date().toISOString().slice(0, 10)).slice(0, 10);
  const endDate = String(b.end_date || isoDateAddDays(startDate, 28)).slice(0, 10);
  const setting = String(b.setting || 'Clinic');
  const roleFilter = String(b.role_filter || 'RBT');
  const cfg = getScheduleConfig(getUserClinicId(u));
  const bufferMin = b.buffer_min !== undefined && b.buffer_min !== ''
    ? Math.max(0, Number(b.buffer_min) || 0)
    : Number((cfg.defaultBuffers && cfg.defaultBuffers[setting]) ?? DEFAULT_SCHEDULE_BUFFERS[setting] ?? 0);

  const staffList = all('SELECT id,name,role,clinic_id FROM users WHERE role IN (\'RBT\',\'BCBA\')')
    .filter((usr) => (isSuper || (Number(usr.clinic_id) || 1) === uClinic) && (roleFilter === 'ALL' || usr.role === roleFilter));
  const existingAppts = all('SELECT a.*, c.name client, u.name staff FROM appointments a JOIN clients c ON c.id=a.client_id JOIN users u ON u.id=a.user_id');

  const sampleDates = generateRecurringCandidates({
    client_id: clientId,
    user_id: staffList[0] ? staffList[0].id : 1,
    days_of_week: daysOfWeek,
    start_time: minToHhmm(winStartMin),
    end_time: minToHhmm(Math.min(winEndMin, winStartMin + durationMin)),
    start_date: startDate,
    end_date: endDate,
    setting,
    buffer_min: bufferMin
  }, cfg).map((c) => c.date);

  const matches = [];
  staffList.forEach((st) => {
    let bestForStaff = [];
    for (let slotStart = winStartMin; slotStart + durationMin <= winEndMin; slotStart += 60) {
      const slotEnd = slotStart + durationMin;
      const stStr = minToHhmm(slotStart);
      const enStr = minToHhmm(slotEnd);
      let openDates = 0;
      const conflictDates = [];
      sampleDates.forEach((d) => {
        const res = evaluateAppointmentSafeguards(
          { client_id: clientId, user_id: st.id, date: d, start_time: stStr, end_time: enStr, setting, buffer_min: bufferMin },
          existingAppts,
          cfg,
          null
        );
        if (res.ok) openDates++;
        else conflictDates.push({ date: d, reason: res.conflicts[0] ? res.conflicts[0].message : 'Conflict' });
      });
      const totalDates = Math.max(1, sampleDates.length);
      const matchPct = Math.round((openDates / totalDates) * 100);
      if (openDates > 0) {
        bestForStaff.push({
          user_id: st.id,
          staff_name: st.name,
          role: st.role,
          start_time: stStr,
          end_time: enStr,
          open_dates: openDates,
          total_dates: sampleDates.length,
          match_pct: matchPct,
          conflict_count: conflictDates.length,
          sample_conflicts: conflictDates.slice(0, 3),
          setting,
          buffer_min: bufferMin
        });
      }
    }
    bestForStaff.sort((a, z) => (z.match_pct - a.match_pct) || a.start_time.localeCompare(z.start_time));
    matches.push(...bestForStaff.slice(0, 4));
  });

  matches.sort((a, z) => (z.match_pct - a.match_pct) || (z.open_dates - a.open_dates) || a.start_time.localeCompare(z.start_time));
  return {
    total_dates_checked: sampleDates.length,
    days_of_week: daysOfWeek,
    duration_min: durationMin,
    setting,
    buffer_min: bufferMin,
    matches: matches.slice(0, 20)
  };
});

route('PUT', '/api/schedule/availability', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const userId = +(b.user_id || 0);
  if (!userId) bad(400, 'user_id is required');
  const targetUser = get('SELECT id,clinic_id FROM users WHERE id=?', userId);
  if (!targetUser) bad(404, 'Staff member not found');
  if (u.role !== 'SUPER_ADMIN' && (Number(targetUser.clinic_id) || 1) !== getUserClinicId(u)) {
    bad(403, 'Not allowed to modify availability for another clinic');
  }
  const targetClinic = Number(targetUser.clinic_id) || getUserClinicId(u) || 1;
  const cfg = getScheduleConfig(targetClinic);
  const current = getStaffAvailabilityEntry(cfg, userId);
  if (b.workingHours && typeof b.workingHours === 'object') {
    for (let d = 0; d <= 6; d++) {
      const inc = b.workingHours[String(d)] || b.workingHours[d];
      if (inc) {
        current.workingHours[String(d)] = {
          enabled: inc.enabled !== false,
          start: String(inc.start || current.workingHours[String(d)].start).slice(0, 5),
          end: String(inc.end || current.workingHours[String(d)].end).slice(0, 5)
        };
      }
    }
  }
  if (b.add_unavailable && b.add_unavailable.date) {
    current.unavailableBlocks.push({
      id: `unav_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      date: String(b.add_unavailable.date).slice(0, 10),
      start: String(b.add_unavailable.start || '08:00').slice(0, 5),
      end: String(b.add_unavailable.end || '18:00').slice(0, 5),
      reason: String(b.add_unavailable.reason || 'Unavailable / PTO')
    });
  }
  if (b.remove_unavailable_id) {
    current.unavailableBlocks = current.unavailableBlocks.filter((x) => x.id !== b.remove_unavailable_id);
  }
  if (b.defaultBuffers && typeof b.defaultBuffers === 'object') {
    cfg.defaultBuffers = { ...cfg.defaultBuffers, ...b.defaultBuffers };
  }
  cfg.staffAvailability[String(userId)] = current;
  saveScheduleConfig(cfg, targetClinic);
  logAudit(u, { entity_type: 'staff_availability', entity_id: userId, action: 'UPDATE_AVAILABILITY', details: `Updated availability & working hours for staff #${userId}` });
  return { ok: true, availability: current, defaultBuffers: cfg.defaultBuffers };
});

route('POST', '/api/schedule/holidays', (u, b) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const dateStr = String(b.date || '').slice(0, 10);
  if (!dateStr) bad(400, 'Date is required');
  const uClinic = getUserClinicId(u);
  const cfg = getScheduleConfig(uClinic);
  const entry = {
    id: `hol_${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
    clinic_id: uClinic,
    date: dateStr,
    label: String(b.label || 'Agency Holiday / Blackout').trim(),
    scope: ['agency', 'clinician', 'client'].includes(b.scope) ? b.scope : 'agency',
    target_id: b.target_id ? +b.target_id : null,
    notes: String(b.notes || '')
  };
  cfg.holidays = [...(cfg.holidays || []), entry].sort((a, z) => String(a.date).localeCompare(String(z.date)));
  saveScheduleConfig(cfg, uClinic);
  logAudit(u, { entity_type: 'schedule_holiday', action: 'ADD_HOLIDAY', details: `Added ${entry.scope} blackout on ${entry.date}: ${entry.label}` });
  return { ok: true, holiday: entry, holidays: cfg.holidays };
});

route('DELETE', '/api/schedule/holidays/:id', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const cfg = getScheduleConfig(uClinic);
  const target = (cfg.holidays || []).find((h) => String(h.id) === String(p.id));
  if (!target) {
    bad(403, 'Not allowed to delete another clinic holiday');
  }
  if (target.clinic_id && u.role !== 'SUPER_ADMIN' && Number(target.clinic_id) !== uClinic) {
    bad(403, 'Not allowed to delete another clinic holiday');
  }
  cfg.holidays = (cfg.holidays || []).filter((h) => String(h.id) !== String(p.id));
  saveScheduleConfig(cfg, uClinic);
  return { ok: true, holidays: cfg.holidays };
});

route('POST', '/api/schedule/notifications/read', (u, b) => {
  // RBTs cannot dismiss or clear schedule update notices; only BCBAs, Practice Owners, and Administrators may dismiss them
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const cfg = getScheduleConfig(uClinic);
  const targetId = b && b.id ? String(b.id) : null;
  (cfg.notifications || []).forEach((n) => {
    if (!targetId || String(n.id) === targetId) {
      if (!Array.isArray(n.read_by)) n.read_by = [];
      if (!n.read_by.includes(Number(u.id))) n.read_by.push(Number(u.id));
    }
  });
  saveScheduleConfig(cfg, uClinic);
  return { ok: true };
});

// Automatic Sequential Drive-Time Compensation Routes (Owner/Admin/BCBA Manage · RBT Self Read-Only · Parents Blocked)
route('GET', '/api/schedule/drive-time', (u, b, p, ctx) => {
  const q = (ctx && ctx.query) || {};
  return computeDriveTimeReport(u, {
    start: q.start,
    end: q.end,
    user_id: q.user_id,
    include_all_roles: q.include_all_roles
  });
});

route('PUT', '/api/schedule/drive-time/settings', (u, b) => {
  const { clinicId, cfg } = requireDriveTimeManage(u);
  const next = { ...cfg };
  if (b.enabled !== undefined) next.enabled = Boolean(b.enabled);
  if (b.hourly_rate !== undefined) {
    const hr = Number(b.hourly_rate);
    if (!Number.isFinite(hr) || hr < 0 || hr > 250) bad(400, 'Drive hourly rate must be between $0 and $250');
    next.hourly_rate = Number(hr.toFixed(2));
  }
  if (b.mileage_rate !== undefined) {
    const mr = Number(b.mileage_rate);
    if (!Number.isFinite(mr) || mr < 0 || mr > 10) bad(400, 'Mileage rate must be between $0 and $10/mile');
    next.mileage_rate = Number(mr.toFixed(3));
  }
  if (b.default_drive_min !== undefined) {
    const dm = Number(b.default_drive_min);
    if (!Number.isFinite(dm) || dm < 0 || dm > 180) bad(400, 'Default drive minutes must be between 0 and 180');
    next.default_drive_min = Math.round(dm);
  }
  if (b.max_paid_drive_min !== undefined) {
    const mp = Number(b.max_paid_drive_min);
    if (!Number.isFinite(mp) || mp < 5 || mp > 240) bad(400, 'Max paid drive minutes must be between 5 and 240');
    next.max_paid_drive_min = Math.round(mp);
  }
  if (b.max_auto_gap_min !== undefined) {
    const mg = Number(b.max_auto_gap_min);
    if (!Number.isFinite(mg) || mg < 15 || mg > 360) bad(400, 'Max sequential gap minutes must be between 15 and 360');
    next.max_auto_gap_min = Math.round(mg);
  }
  if (b.include_split_shift_allowance !== undefined) {
    next.include_split_shift_allowance = Boolean(b.include_split_shift_allowance);
  }
  if (b.rbt_self_view !== undefined) {
    next.rbt_self_view = Boolean(b.rbt_self_view);
  }
  if (Array.isArray(b.allowed_roles)) {
    next.allowed_roles = sanitizeAllowedDriveRoles(b.allowed_roles);
  }
  if (b.staff_rates && typeof b.staff_rates === 'object') {
    const cleanRates = {};
    Object.entries(b.staff_rates).forEach(([uid, rate]) => {
      if (rate === '' || rate === null || rate === undefined) return;
      const num = Number(rate);
      if (Number.isFinite(num) && num >= 0 && num <= 250) {
        cleanRates[String(Number(uid))] = Number(num.toFixed(2));
      }
    });
    next.staff_rates = cleanRates;
  }
  const saved = saveDriveTimeConfig(clinicId, next);
  logAudit(u, { entity_type: 'drive_time_comp', action: 'UPDATE_DRIVE_TIME_SETTINGS', details: `Updated sequential drive-time rules: $${saved.hourly_rate}/hr, $${saved.mileage_rate}/mi, maxGap ${saved.max_auto_gap_min}m, maxPaid ${saved.max_paid_drive_min}m, splitShift=${saved.include_split_shift_allowance}, rbtSelf=${saved.rbt_self_view}, roles=[${saved.allowed_roles.join(',')}]` });
  return { ok: true, settings: saved };
});

route('PUT', '/api/schedule/drive-time/override', (u, b) => {
  const { clinicId, cfg } = requireDriveTimeManage(u);
  const segKey = String((b && b.segment_key) || '').trim();
  if (!segKey || !/^\d+:\d+->\d+$/.test(segKey)) bad(400, 'Valid segment_key is required');
  const nextOverrides = { ...(cfg.overrides || {}) };
  const prev = nextOverrides[segKey] || {};
  const nextEntry = {
    minutes: b.minutes !== undefined
      ? (b.minutes === '' || b.minutes === null ? null : Math.max(0, Math.min(240, Math.round(Number(b.minutes)))))
      : (prev.minutes ?? null),
    miles: b.miles !== undefined
      ? Math.max(0, Math.min(500, Number(Number(b.miles || 0).toFixed(1))))
      : (Number(prev.miles) || 0),
    status: b.status && ['auto', 'approved', 'excluded'].includes(String(b.status))
      ? String(b.status)
      : (prev.status || 'auto'),
    notes: b.notes !== undefined ? String(b.notes).slice(0, 300) : (prev.notes || ''),
    reviewed_by: u.name,
    reviewed_at: new Date().toISOString()
  };
  nextOverrides[segKey] = nextEntry;
  saveDriveTimeConfig(clinicId, { ...cfg, overrides: nextOverrides });
  logAudit(u, { entity_type: 'drive_time_comp', action: 'UPDATE_DRIVE_TIME_SEGMENT', details: `Updated drive segment ${segKey}: status=${nextEntry.status}, minutes=${nextEntry.minutes ?? 'auto'}, miles=${nextEntry.miles}` });
  return { ok: true, segment_key: segKey, override: nextEntry };
});

route('POST', '/api/schedule/drive-time/approve-all', (u, b) => {
  const { clinicId, cfg } = requireDriveTimeManage(u);
  const report = computeDriveTimeReport(u, {
    start: b && b.start,
    end: b && b.end,
    user_id: b && b.user_id
  });
  const nextOverrides = { ...(cfg.overrides || {}) };
  const nowIso = new Date().toISOString();
  let approvedCount = 0;
  report.segments.forEach((seg) => {
    if (seg.status === 'auto') {
      const prev = nextOverrides[seg.segment_key] || {};
      nextOverrides[seg.segment_key] = {
        minutes: prev.minutes ?? null,
        miles: Number(prev.miles) || 0,
        status: 'approved',
        notes: prev.notes || '',
        reviewed_by: u.name,
        reviewed_at: nowIso
      };
      approvedCount++;
    }
  });
  saveDriveTimeConfig(clinicId, { ...cfg, overrides: nextOverrides });
  logAudit(u, { entity_type: 'drive_time_comp', action: 'APPROVE_ALL_DRIVE_TIME', details: `Bulk-approved ${approvedCount} RBT drive-time segment(s) (${report.period.start} to ${report.period.end})` });
  return { ok: true, approved_count: approvedCount };
});

route('GET', '/api/schedule/drive-time/export-csv', (u, b, p, ctx) => {
  requireDriveTimeManage(u);
  const q = (ctx && ctx.query) || {};
  const report = computeDriveTimeReport(u, {
    start: q.start,
    end: q.end,
    user_id: q.user_id,
    include_all_roles: q.include_all_roles
  });
  const csvEsc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const header = [
    'Date', 'RBT', 'From Client', 'From Setting', 'From Address', 'From End',
    'To Client', 'To Setting', 'To Address', 'To Start', 'Schedule Gap (min)',
    'Auto Drive (min)', 'Paid Drive (min)', 'Drive Hourly Rate ($)', 'Drive Wage Pay ($)',
    'Miles', 'Mileage Rate ($/mi)', 'Mileage Reimbursement ($)', 'Total Compensation ($)',
    'Status', 'Calculation Basis', 'Reviewed By', 'Notes'
  ];
  const rows = report.segments.map((s) => [
    s.date, s.staff_name, s.from_client, s.from_setting, s.from_address, s.from_end,
    s.to_client, s.to_setting, s.to_address, s.to_start, s.gap_min,
    s.auto_minutes, s.paid_minutes, s.hourly_rate.toFixed(2), s.drive_pay.toFixed(2),
    s.miles.toFixed(1), s.mileage_rate.toFixed(3), s.mileage_pay.toFixed(2), s.total_pay.toFixed(2),
    s.status, s.calculation_basis, s.reviewed_by, s.notes
  ]);
  const csv = [header.map(csvEsc).join(','), ...rows.map((r) => r.map(csvEsc).join(','))].join('\n');
  logAudit(u, { entity_type: 'drive_time_comp', action: 'EXPORT_DRIVE_TIME_CSV', details: `Exported RBT drive-time payroll CSV (${report.period.start} to ${report.period.end}, ${rows.length} legs, $${report.totals.totalCompensation.toFixed(2)})` });
  return {
    filename: `RBT_Drive_Time_Compensation_${report.period.start}_to_${report.period.end}.csv`,
    rowCount: rows.length,
    totalCompensation: report.totals.totalCompensation,
    csv
  };
});
route('GET', '/api/staff', (u, _b, _p, ctx) => {
  need(u, 'BCBA', 'RBT', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const isSuper = u.role === 'SUPER_ADMIN';
  const includeDisabled = ctx && ctx.query && ctx.query.include_disabled === '1';
  return all('SELECT id,name,email,role,clinic_id,status FROM users WHERE role IN (\'RBT\',\'BCBA\',\'ADMIN\',\'OWNER\')')
    .filter((usr) => (isSuper || (Number(usr.clinic_id) || 1) === uClinic) && (includeDisabled || String(usr.status || 'active') !== 'disabled'))
    .map(({ id, name, email, role, clinic_id, status }) => ({ id, name, email, role, clinic_id: Number(clinic_id) || 1, status: String(status || 'active') }));
});

route('GET', '/api/staff/profiles', (u, _b, _p, ctx) => {
  need(u, 'BCBA', 'RBT', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const isSuper = u.role === 'SUPER_ADMIN';
  const q = (ctx && (ctx.query || ctx.q)) || {};
  const clinicianId = Number(q.clinician_id || q.user_id) || 0;
  const roleFilter = String(q.role || '').trim().toUpperCase();
  const statusFilter = String(q.status || '').trim().toLowerCase();
  const locFilter = String(q.location || '').trim().toLowerCase();
  const credFilter = String(q.credential_type || '').trim().toLowerCase();
  const search = String(q.search || '').trim().toLowerCase();
  const expWithin = Number(q.expiring_within) || 0;

  let staffUsers = all('SELECT id,name,email,role,clinic_id,status,created_at FROM users')
    .filter((usr) => ['RBT', 'BCBA', 'ADMIN', 'OWNER'].includes(usr.role) && String(usr.status || 'active') !== 'disabled' && (isSuper || (Number(usr.clinic_id) || 1) === uClinic));
  if (u.role === 'RBT') {
    staffUsers = staffUsers.filter((usr) => Number(usr.id) === Number(u.id));
  }

  const fullProfiles = staffUsers.map((usr) => hydrateStaffProfile(u, usr, { includeAudit: false, includeDocuments: true }));
  const allStaff = fullProfiles
    .map((p) => ({
      id: Number(p.user_id),
      name: p.name,
      role: p.role,
      role_template: p.role_template || p.role,
      job_title: p.job_title || ''
    }))
    .sort((a, b) => String(a.name || '').localeCompare(String(b.name || '')));

  let profiles = fullProfiles.slice();
  if (clinicianId > 0) {
    profiles = profiles.filter((p) => Number(p.user_id) === clinicianId);
  }
  if (roleFilter && roleFilter !== 'ALL') {
    profiles = profiles.filter((p) => {
      const pr = String(p.role || '').toUpperCase();
      const pt = String(p.role_template || '').toUpperCase();
      if (roleFilter === 'ADMIN') return pr === 'ADMIN' || pr === 'OWNER' || pt === 'ADMIN';
      return pr === roleFilter || pt === roleFilter;
    });
  }
  if (statusFilter && statusFilter !== 'all') {
    profiles = profiles.filter((p) => p.compliance_status === statusFilter || String(p.employment_status || '').toLowerCase() === statusFilter);
  }
  if (locFilter && locFilter !== 'all') {
    profiles = profiles.filter((p) => String(p.work_locations || '').toLowerCase().includes(locFilter));
  }
  if (credFilter && credFilter !== 'all') {
    profiles = profiles.filter((p) => String(p.credential_type || '').toLowerCase().includes(credFilter));
  }
  if (expWithin > 0) {
    profiles = profiles.filter((p) => (p.compliance_items || []).some((it) => it.daysLeft !== null && it.daysLeft <= expWithin));
  }
  if (search) {
    profiles = profiles.filter((p) =>
      `${p.name} ${p.email} ${p.role} ${p.role_template || ''} ${p.job_title} ${p.staff_code} ${p.credential_type} ${p.work_locations} ${(p.supervising_bcba && p.supervising_bcba.name) || ''} ${(p.assigned_clients || []).map((c) => c.name).join(' ')}`.toLowerCase().includes(search)
    );
  }

  const bcbas = all('SELECT id,name,role,clinic_id,status FROM users')
    .filter((usr) => usr.role === 'BCBA' && String(usr.status || 'active') !== 'disabled' && (isSuper || (Number(usr.clinic_id) || 1) === uClinic))
    .map(({ id, name }) => ({ id, name }));

  const compliance = u.role === 'RBT' ? null : buildAgencyComplianceDashboard(u, uClinic);
  return {
    profiles,
    allStaff,
    totalUnfiltered: fullProfiles.length,
    bcbas,
    docTypes: STAFF_DOC_TYPES,
    roleTemplates: STAFF_ROLE_TEMPLATES,
    complianceSummary: compliance ? compliance.summary : null,
    complianceAlerts: compliance ? compliance.alerts : [],
    complianceConfig: getComplianceConfig(uClinic),
    canManageCompliance: ['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role),
    canEditProfiles: ['BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)
  };
});

route('GET', '/api/staff/compliance', (u) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  return buildAgencyComplianceDashboard(u, uClinic);
});

route('PUT', '/api/staff/compliance/config', (u, b) => {
  need(u, 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const updated = saveComplianceConfig(b || {}, uClinic, u.name);
  logAudit(u, {
    entity_type: 'compliance_config',
    entity_id: uClinic,
    action: 'UPDATE_COMPLIANCE_CONFIG',
    details: `Updated credential compliance reminders (${updated.reminder_days.join('/')}d) and compatibility rules`
  });
  return { ok: true, config: updated };
});

route('GET', '/api/staff/compliance/export-csv', (u) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const uClinic = getUserClinicId(u);
  const dash = buildAgencyComplianceDashboard(u, uClinic);
  const csvEsc = (v) => `"${String(v == null ? '' : v).replace(/"/g, '""')}"`;
  const header = ['Staff ID', 'Name', 'Role', 'Job Title', 'Employment Status', 'Work Locations', 'Credential Type', 'Cert Expiration', 'State License Exp', 'CPR Status', 'CPR Expiration', 'Background Clearance', 'Payer Enrollment', 'Supervising BCBA', 'Assigned Clients', 'Compliance Status', 'Verified By', 'Verified At'];
  const rows = dash.profiles.map((p) => [
    p.staff_code,
    p.name,
    p.role,
    p.job_title,
    p.employment_status,
    p.work_locations,
    p.credential_type,
    p.cert_expiration_date || 'N/A',
    p.state_license_expiration || 'N/A',
    p.cpr_status,
    p.cpr_expiration_date || 'N/A',
    p.background_status,
    p.payer_enrollment_status,
    p.supervising_bcba ? p.supervising_bcba.name : '',
    (p.assigned_clients || []).map((c) => c.name).join('; '),
    p.compliance_label,
    p.verified_by || '',
    p.verified_at || ''
  ]);
  const csv = [header.map(csvEsc).join(','), ...rows.map((r) => r.map(csvEsc).join(','))].join('\n');
  logAudit(u, {
    entity_type: 'staff_compliance',
    entity_id: uClinic,
    action: 'STAFF_COMPLIANCE_EXPORT',
    details: `Exported clinical staff credential compliance CSV (${rows.length} staff rows)`
  });
  return {
    filename: `Clinical_Staff_Credential_Compliance_${getLocalDate()}.csv`,
    rowCount: rows.length,
    csv
  };
});

route('GET', '/api/staff/:id/profile', (u, _b, p, ctx) => {
  need(u, 'BCBA', 'RBT', 'OWNER', 'ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', targetId);
  if (!targetUser || !['RBT', 'BCBA', 'ADMIN', 'OWNER'].includes(targetUser.role)) bad(404, 'Clinical staff member not found');
  const uClinic = getUserClinicId(u);
  if (u.role !== 'SUPER_ADMIN' && (Number(targetUser.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to access staff profiles from another clinic');
  }
  if (u.role === 'RBT' && Number(u.id) !== targetId) {
    bad(403, 'RBTs can only view their own Clinical Staff Profile');
  }
  const profile = hydrateStaffProfile(u, targetUser, { includeAudit: true, includeDocuments: true });
  const bcbas = all('SELECT id,name,role,clinic_id,status FROM users')
    .filter((usr) => usr.role === 'BCBA' && String(usr.status || 'active') !== 'disabled' && (u.role === 'SUPER_ADMIN' || (Number(usr.clinic_id) || 1) === (Number(targetUser.clinic_id) || 1)))
    .map(({ id, name }) => ({ id, name }));
  logAudit(u, {
    entity_type: 'staff_profile',
    entity_id: targetId,
    action: 'STAFF_PROFILE_READ',
    ip_address: ctx && ctx.ip,
    user_agent: ctx && ctx.userAgent,
    details: `${u.role} viewed Clinical Staff Profile for ${targetUser.name}`
  });
  return { profile, bcbas, docTypes: STAFF_DOC_TYPES, roleTemplates: STAFF_ROLE_TEMPLATES };
});

route('PUT', '/api/staff/:id/profile', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', targetId);
  if (!targetUser || !['RBT', 'BCBA', 'ADMIN', 'OWNER'].includes(targetUser.role)) bad(404, 'Clinical staff member not found');
  const uClinic = getUserClinicId(u);
  if (u.role !== 'SUPER_ADMIN' && (Number(targetUser.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to edit staff profiles from another clinic');
  }
  const prof = getOrCreateStaffProfileRow(targetUser);
  const cleanStr = (v, fallback = '') => (v === undefined ? fallback : String(v ?? '').trim());
  const validRoleTpl = ['RBT', 'BCBA', 'BCaBA', 'ADMIN'].includes(b.role_template) ? b.role_template : prof.role_template;
  const validEmpStatus = ['Active', 'Onboarding', 'On Leave', 'Inactive'].includes(b.employment_status) ? b.employment_status : prof.employment_status;
  const validEmpType = ['Full-Time', 'Part-Time', 'Contractor', 'Per Diem'].includes(b.employment_type) ? b.employment_type : prof.employment_type;
  const validCredStatuses = new Set(['active_verified', 'pending_verification', 'missing', 'expired', 'suspended']);
  const validPayerStatuses = new Set(['enrolled_active', 'pending_enrollment', 'not_required', 'lapsed']);

  const certStatus = validCredStatuses.has(b.cert_status) ? b.cert_status : prof.cert_status;
  const cprStatus = validCredStatuses.has(b.cpr_status) ? b.cpr_status : prof.cpr_status;
  const bgStatus = validCredStatuses.has(b.background_status) ? b.background_status : prof.background_status;
  const compStatus = validCredStatuses.has(b.competency_status) ? b.competency_status : prof.competency_status;
  const payerStatus = validPayerStatuses.has(b.payer_enrollment_status) ? b.payer_enrollment_status : prof.payer_enrollment_status;

  let supBcbaId = prof.supervising_bcba_id;
  if (b.supervising_bcba_id !== undefined) {
    if (b.supervising_bcba_id === null || b.supervising_bcba_id === '') {
      supBcbaId = null;
    } else {
      const supU = get('SELECT id,role,clinic_id FROM users WHERE id=?', Number(b.supervising_bcba_id));
      if (!supU || supU.role !== 'BCBA' || (u.role !== 'SUPER_ADMIN' && (Number(supU.clinic_id) || 1) !== (Number(targetUser.clinic_id) || 1))) {
        bad(400, 'Selected supervising BCBA is invalid for this clinic');
      }
      supBcbaId = Number(supU.id);
    }
  }

  const trainingsJson = Array.isArray(b.required_trainings)
    ? JSON.stringify(b.required_trainings.slice(0, 20).map((t) => ({
        name: String(t.name || '').trim(),
        status: validCredStatuses.has(t.status) ? t.status : 'pending_verification',
        completed_date: String(t.completed_date || '').slice(0, 10),
        expiration_date: String(t.expiration_date || '').slice(0, 10)
      })).filter((t) => t.name))
    : prof.required_trainings_json;

  const nowIso = new Date().toISOString();
  const markVerified = Boolean(b.mark_verified || (certStatus === 'active_verified' && prof.cert_status !== 'active_verified'));
  const verifiedBy = markVerified ? `${u.name} (${u.role})` : prof.verified_by;
  const verifiedAt = markVerified ? nowIso : prof.verified_at;
  const verificationNote = b.verification_note !== undefined ? cleanStr(b.verification_note) : prof.verification_note;

  const keepOrUpdateSecret = (incoming, current) => {
    if (incoming === undefined) return current || '';
    const s = String(incoming ?? '').trim();
    if (s.startsWith('••••')) return current || '';
    return s;
  };

  run(
    `UPDATE staff_profiles SET
      staff_code=?, job_title=?, role_template=?, phone=?,
      employment_status=?, employment_type=?, hire_date=?, work_locations=?,
      credential_type=?, issuing_org=?, cert_number=?, cert_status=?, cert_issue_date=?, cert_expiration_date=?,
      state_license_number=?, state_license_state=?, state_license_expiration=?,
      cpr_status=?, cpr_expiration_date=?, background_status=?, background_verified_date=?,
      competency_status=?, competency_date=?, required_trainings_json=?,
      npi_number=?, payer_enrollment_status=?, payer_enrollment_effective_date=?, payer_notes=?,
      supervising_bcba_id=?, primary_service_code=?, approved_service_codes=?,
      supervision_requirement_pct=?, supervision_requirement_note=?, caseload_capacity=?,
      verified_by=?, verified_at=?, verification_note=?, updated_by=?, updated_at=?
    WHERE id=?`,
    cleanStr(b.staff_code, prof.staff_code),
    cleanStr(b.job_title, prof.job_title),
    validRoleTpl,
    cleanStr(b.phone, prof.phone),
    validEmpStatus,
    validEmpType,
    cleanStr(b.hire_date, prof.hire_date).slice(0, 10),
    cleanStr(b.work_locations, prof.work_locations),
    cleanStr(b.credential_type, prof.credential_type),
    cleanStr(b.issuing_org, prof.issuing_org),
    keepOrUpdateSecret(b.cert_number, prof.cert_number),
    certStatus,
    cleanStr(b.cert_issue_date, prof.cert_issue_date).slice(0, 10),
    cleanStr(b.cert_expiration_date, prof.cert_expiration_date).slice(0, 10),
    keepOrUpdateSecret(b.state_license_number, prof.state_license_number),
    cleanStr(b.state_license_state, prof.state_license_state).slice(0, 8),
    cleanStr(b.state_license_expiration, prof.state_license_expiration).slice(0, 10),
    cprStatus,
    cleanStr(b.cpr_expiration_date, prof.cpr_expiration_date).slice(0, 10),
    bgStatus,
    cleanStr(b.background_verified_date, prof.background_verified_date).slice(0, 10),
    compStatus,
    cleanStr(b.competency_date, prof.competency_date).slice(0, 10),
    trainingsJson,
    keepOrUpdateSecret(b.npi_number, prof.npi_number),
    payerStatus,
    cleanStr(b.payer_enrollment_effective_date, prof.payer_enrollment_effective_date).slice(0, 10),
    cleanStr(b.payer_notes, prof.payer_notes),
    supBcbaId,
    cleanStr(b.primary_service_code, prof.primary_service_code),
    cleanStr(b.approved_service_codes, prof.approved_service_codes),
    b.supervision_requirement_pct !== undefined ? Math.max(0, Math.min(100, Number(b.supervision_requirement_pct) || 0)) : prof.supervision_requirement_pct,
    cleanStr(b.supervision_requirement_note, prof.supervision_requirement_note),
    b.caseload_capacity !== undefined ? Math.max(0, Math.min(100, Number(b.caseload_capacity) || 0)) : prof.caseload_capacity,
    verifiedBy,
    verifiedAt,
    verificationNote,
    u.name,
    nowIso,
    prof.id
  );

  logAudit(u, {
    entity_type: 'staff_profile',
    entity_id: targetId,
    action: markVerified ? 'STAFF_CREDENTIAL_VERIFY' : 'STAFF_PROFILE_UPDATE',
    details: `${markVerified ? 'Verified credentials and updated' : 'Updated'} Clinical Staff Profile for ${targetUser.name} (cert=${certStatus}, exp=${cleanStr(b.cert_expiration_date, prof.cert_expiration_date) || 'none'}, payer=${payerStatus})`
  });

  return { ok: true, profile: hydrateStaffProfile(u, targetUser, { includeAudit: true, includeDocuments: true }) };
});

route('POST', '/api/staff/:id/documents', (u, b, p) => {
  need(u, 'BCBA', 'RBT', 'OWNER', 'ADMIN');
  const targetId = Number(p.id);
  const targetUser = get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', targetId);
  if (!targetUser || !['RBT', 'BCBA', 'ADMIN', 'OWNER'].includes(targetUser.role)) bad(404, 'Clinical staff member not found');
  const uClinic = getUserClinicId(u);
  if (u.role !== 'SUPER_ADMIN' && (Number(targetUser.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to upload documents for another clinic');
  }
  if (u.role === 'RBT' && Number(u.id) !== targetId) {
    bad(403, 'RBTs may only upload documents to their own profile');
  }
  const docType = STAFF_DOC_TYPES[b.doc_type] ? b.doc_type : 'training_certificate';
  if (STAFF_DOC_TYPES[docType].restricted && !['OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)) {
    bad(403, 'Employment documents are restricted to Practice Owners and Administrators');
  }
  const title = String(b.title || STAFF_DOC_TYPES[docType].label).trim();
  const fileName = String(b.file_name || `${docType}.pdf`).trim().slice(0, 140);
  const mimeType = String(b.mime_type || 'application/pdf').trim().slice(0, 80);
  const dataUrl = String(b.file_data_url || '').trim();
  if (dataUrl) {
    if (dataUrl.length > 500000) bad(400, 'Document file exceeds 350 KB upload limit');
    if (!/^data:(application\/pdf|image\/(png|jpeg|jpg|webp)|text\/plain);base64,/i.test(dataUrl)) {
      bad(400, 'Unsupported document format. Upload PDF, PNG, JPEG, WebP, or plain text.');
    }
  }
  const existingSame = all('SELECT version FROM staff_documents WHERE user_id=? AND doc_type=?', targetId, docType);
  const nextVersion = existingSame.reduce((m, r) => Math.max(m, Number(r.version) || 0), 0) + 1;
  const canInstantVerify = ['OWNER', 'ADMIN', 'BCBA', 'SUPER_ADMIN'].includes(u.role) && b.mark_verified === true;
  const status = canInstantVerify ? 'active_verified' : 'pending_verification';
  const nowIso = new Date().toISOString();
  const issueDate = String(b.issue_date || '').slice(0, 10);
  const expDate = String(b.expiration_date || '').slice(0, 10);
  const reviewNote = String(b.review_note || '').trim();

  const res = run(
    'INSERT INTO staff_documents(user_id,clinic_id,doc_type,title,file_name,mime_type,file_data_url,version,status,issue_date,expiration_date,uploaded_by,uploaded_at,reviewer_name,reviewed_at,review_note) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    targetId, Number(targetUser.clinic_id) || 1, docType, title, fileName, mimeType, dataUrl, nextVersion, status,
    issueDate, expDate, `${u.name} (${u.role})`, nowIso,
    canInstantVerify ? `${u.name} (${u.role})` : '',
    canInstantVerify ? nowIso : '',
    reviewNote
  );
  logAudit(u, {
    entity_type: 'staff_document',
    entity_id: targetId,
    action: 'STAFF_DOCUMENT_UPLOAD',
    details: `Uploaded ${title} v${nextVersion} (${fileName}) for ${targetUser.name} [status=${status}]`
  });
  return {
    ok: true,
    document_id: Number(res.lastInsertRowid),
    version: nextVersion,
    status,
    profile: hydrateStaffProfile(u, targetUser, { includeAudit: true, includeDocuments: true })
  };
});

route('PUT', '/api/staff/:id/documents/:docId/verify', (u, b, p) => {
  need(u, 'BCBA', 'OWNER', 'ADMIN');
  const targetId = Number(p.id);
  const docId = Number(p.docId);
  const targetUser = get('SELECT id,name,email,role,clinic_id,created_at FROM users WHERE id=?', targetId);
  if (!targetUser) bad(404, 'Staff member not found');
  const uClinic = getUserClinicId(u);
  if (u.role !== 'SUPER_ADMIN' && (Number(targetUser.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to verify documents for another clinic');
  }
  const doc = get('SELECT * FROM staff_documents WHERE id=? AND user_id=?', docId, targetId);
  if (!doc) bad(404, 'Document not found');
  const nextStatus = ['active_verified', 'pending_verification', 'expired', 'missing'].includes(b.status) ? b.status : 'active_verified';
  const nextExp = b.expiration_date !== undefined ? String(b.expiration_date || '').slice(0, 10) : (doc.expiration_date || '');
  const reviewNote = String(b.review_note || '').trim() || `Verified by ${u.name}`;
  const nowIso = new Date().toISOString();

  run(
    'UPDATE staff_documents SET status=?, expiration_date=?, reviewer_name=?, reviewed_at=?, review_note=? WHERE id=?',
    nextStatus, nextExp, `${u.name} (${u.role})`, nowIso, reviewNote, doc.id
  );

  const prof = getOrCreateStaffProfileRow(targetUser);
  if (prof) {
    if (doc.doc_type === 'rbt_certification' || doc.doc_type === 'bcba_certification') {
      run('UPDATE staff_profiles SET cert_status=?, cert_expiration_date=?, verified_by=?, verified_at=?, verification_note=?, updated_by=?, updated_at=? WHERE id=?',
        nextStatus, nextExp || prof.cert_expiration_date, `${u.name} (${u.role})`, nowIso, reviewNote, u.name, nowIso, prof.id);
    } else if (doc.doc_type === 'state_license') {
      run('UPDATE staff_profiles SET state_license_expiration=?, verified_by=?, verified_at=?, updated_by=?, updated_at=? WHERE id=?',
        nextExp || prof.state_license_expiration, `${u.name} (${u.role})`, nowIso, u.name, nowIso, prof.id);
    } else if (doc.doc_type === 'cpr_first_aid') {
      run('UPDATE staff_profiles SET cpr_status=?, cpr_expiration_date=?, updated_by=?, updated_at=? WHERE id=?',
        nextStatus, nextExp || prof.cpr_expiration_date, u.name, nowIso, prof.id);
    } else if (doc.doc_type === 'background_clearance') {
      run('UPDATE staff_profiles SET background_status=?, background_verified_date=?, updated_by=?, updated_at=? WHERE id=?',
        nextStatus, nextStatus === 'active_verified' ? getLocalDate() : prof.background_verified_date, u.name, nowIso, prof.id);
    } else if (doc.doc_type === 'competency_assessment') {
      run('UPDATE staff_profiles SET competency_status=?, competency_date=?, updated_by=?, updated_at=? WHERE id=?',
        nextStatus, nextStatus === 'active_verified' ? getLocalDate() : prof.competency_date, u.name, nowIso, prof.id);
    } else if (doc.doc_type === 'payer_credentialing') {
      const pSt = nextStatus === 'active_verified' ? 'enrolled_active' : (nextStatus === 'expired' ? 'lapsed' : 'pending_enrollment');
      run('UPDATE staff_profiles SET payer_enrollment_status=?, updated_by=?, updated_at=? WHERE id=?',
        pSt, u.name, nowIso, prof.id);
    }
  }

  logAudit(u, {
    entity_type: 'staff_document',
    entity_id: targetId,
    action: 'STAFF_CREDENTIAL_VERIFY',
    details: `${u.name} (${u.role}) marked ${doc.title} v${doc.version} as ${nextStatus}${nextExp ? ` (exp ${nextExp})` : ''} — ${reviewNote}`
  });

  return { ok: true, profile: hydrateStaffProfile(u, targetUser, { includeAudit: true, includeDocuments: true }) };
});

route('DELETE', '/api/staff/:id/documents/:docId', (u, _b, p) => {
  need(u, 'OWNER', 'ADMIN');
  const targetId = Number(p.id);
  const docId = Number(p.docId);
  const targetUser = get('SELECT id,name,clinic_id FROM users WHERE id=?', targetId);
  if (!targetUser) bad(404, 'Staff member not found');
  const uClinic = getUserClinicId(u);
  if (u.role !== 'SUPER_ADMIN' && (Number(targetUser.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to delete documents for another clinic');
  }
  const doc = get('SELECT * FROM staff_documents WHERE id=? AND user_id=?', docId, targetId);
  if (!doc) bad(404, 'Document not found');
  run('DELETE FROM staff_documents WHERE id=?', doc.id);
  logAudit(u, {
    entity_type: 'staff_document',
    entity_id: targetId,
    action: 'STAFF_DOCUMENT_DELETE',
    details: `Removed document ${doc.title} v${doc.version} for ${targetUser.name}`
  });
  return { deleted: true, id: doc.id };
});

route('POST', '/api/staff', (u, b) => {
  need(u, 'OWNER', 'ADMIN', 'BCBA');
  if (!b.name || !b.email) bad(400, 'Name and email required');
  const rawRole = String(b.role || 'RBT').trim();
  const upperRole = rawRole.toUpperCase();
  if (upperRole === 'OWNER' && !['OWNER', 'SUPER_ADMIN'].includes(u.role)) {
    bad(403, 'Only a Practice Owner can create another Owner account.');
  }
  const isBcaba = rawRole === 'BCaBA' || upperRole === 'BCABA' || String(b.role_template || '') === 'BCaBA';
  const role = upperRole === 'OWNER'
    ? 'OWNER'
    : (isBcaba ? 'BCBA' : (['BCBA', 'RBT', 'ADMIN', 'BILLER'].includes(upperRole) ? upperRole : 'RBT'));
  const roleTemplate = isBcaba
    ? 'BCaBA'
    : (['RBT', 'BCBA', 'BCaBA', 'ADMIN'].includes(b.role_template)
        ? b.role_template
        : (role === 'BCBA' ? 'BCBA' : (role === 'RBT' ? 'RBT' : 'ADMIN')));
  const uClinic = u.role === 'SUPER_ADMIN' ? (Number(b.clinic_id) || 1) : getUserClinicId(u);
  const clinicLic = getClinicLicense(uClinic);
  if (clinicLic) {
    const activeSeats = all('SELECT id,role,clinic_id,status FROM users').filter((usr) =>
      (Number(usr.clinic_id) || 1) === uClinic && String(usr.status || 'active') !== 'disabled' && ['BCBA', 'RBT', 'ADMIN', 'OWNER'].includes(usr.role)
    ).length;
    if (activeSeats >= Number(clinicLic.max_seats)) {
      bad(403, `License Clinician Seat Cap Reached (${clinicLic.max_seats} staff seats max on ${clinicLic.tier.toUpperCase()} tier). Upgrade clinic license or increase the Per-Seat Cap.`);
    }
  }
  const emailClean = String(b.email).trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(emailClean)) bad(400, 'Please enter a valid work email address');
  if (get('SELECT id FROM users WHERE email=?', emailClean)) bad(409, 'A user with this email already exists');
  const rawPw = String(b.password || '').trim();
  if (rawPw && rawPw.length < 8) bad(400, 'Password must be at least 8 characters (or leave blank to auto-generate).');
  const tempPasswordGenerated = !rawPw;
  const plainPw = rawPw || crypto.randomBytes(10).toString('hex');
  const nowIso = new Date().toISOString();
  const cleanName = String(b.name).trim();
  const r = run(
    'INSERT INTO users(name,email,pw,role,firebase_uid,created_at,clinic_id) VALUES(?,?,?,?,?,?,?)',
    cleanName, emailClean, hash(plainPw), role, FB.generateFirebaseUid(emailClean), nowIso, uClinic
  );
  const newId = Number(r.lastInsertRowid);
  const newUser = get('SELECT * FROM users WHERE id=?', newId);
  const prof = newUser ? getOrCreateStaffProfileRow(newUser) : null;

  if (prof) {
    const tpl = STAFF_ROLE_TEMPLATES[roleTemplate] || STAFF_ROLE_TEMPLATES.RBT;
    const validEmpStatus = ['Active', 'Onboarding', 'On Leave', 'Inactive'].includes(b.employment_status) ? b.employment_status : 'Active';
    const validEmpType = ['Full-Time', 'Part-Time', 'Contractor', 'Per Diem'].includes(b.employment_type) ? b.employment_type : 'Full-Time';
    const validCredStatuses = new Set(['active_verified', 'pending_verification', 'missing', 'expired', 'suspended']);
    const validPayerStatuses = new Set(['enrolled_active', 'pending_enrollment', 'not_required', 'lapsed']);
    const certStatus = validCredStatuses.has(b.cert_status) ? b.cert_status : prof.cert_status;
    const cprStatus = validCredStatuses.has(b.cpr_status) ? b.cpr_status : prof.cpr_status;
    const bgStatus = validCredStatuses.has(b.background_status) ? b.background_status : prof.background_status;
    const payerStatus = validPayerStatuses.has(b.payer_enrollment_status)
      ? b.payer_enrollment_status
      : (roleTemplate === 'ADMIN' ? 'not_required' : prof.payer_enrollment_status);
    let supBcbaId = prof.supervising_bcba_id;
    if (b.supervising_bcba_id !== undefined) {
      if (!b.supervising_bcba_id) {
        supBcbaId = null;
      } else {
        const supU = get('SELECT id,role,clinic_id FROM users WHERE id=?', Number(b.supervising_bcba_id));
        if (supU && supU.role === 'BCBA' && (u.role === 'SUPER_ADMIN' || (Number(supU.clinic_id) || 1) === uClinic)) {
          supBcbaId = Number(supU.id);
        }
      }
    }
    const jobTitle = String(b.job_title || '').trim() || (role === 'OWNER' ? 'Clinical Director / Practice Owner' : tpl.job_title);
    const credType = String(b.credential_type || '').trim() || tpl.credential_type;
    const priCpt = String(b.primary_service_code || '').trim() || tpl.primary_service_code;
    const appCpts = String(b.approved_service_codes || '').trim() || tpl.approved_service_codes;
    const markVerified = certStatus === 'active_verified';
    run(
      `UPDATE staff_profiles SET
        job_title=?, role_template=?, phone=?, employment_status=?, employment_type=?, hire_date=?, work_locations=?,
        credential_type=?, issuing_org=?, cert_number=?, cert_status=?, cert_expiration_date=?,
        state_license_number=?, state_license_state=?, state_license_expiration=?,
        cpr_status=?, cpr_expiration_date=?, background_status=?,
        npi_number=?, payer_enrollment_status=?, supervising_bcba_id=?,
        primary_service_code=?, approved_service_codes=?, supervision_requirement_pct=?, supervision_requirement_note=?,
        verified_by=?, verified_at=?, updated_by=?, updated_at=?
      WHERE id=?`,
      jobTitle,
      roleTemplate,
      String(b.phone || '').trim(),
      validEmpStatus,
      validEmpType,
      String(b.hire_date || nowIso.slice(0, 10)).slice(0, 10),
      String(b.work_locations || 'Clinic, Home, School').trim(),
      credType,
      String(b.issuing_org || tpl.issuing_org).trim(),
      String(b.cert_number || '').trim(),
      certStatus,
      String(b.cert_expiration_date || '').slice(0, 10),
      String(b.state_license_number || '').trim(),
      String(b.state_license_state || '').trim().slice(0, 8),
      String(b.state_license_expiration || '').slice(0, 10),
      cprStatus,
      String(b.cpr_expiration_date || '').slice(0, 10),
      bgStatus,
      String(b.npi_number || '').trim(),
      payerStatus,
      supBcbaId,
      priCpt,
      appCpts,
      tpl.supervision_requirement_pct,
      String(b.supervision_requirement_note || tpl.supervision_requirement_note).trim(),
      markVerified ? `${u.name} (${u.role})` : '',
      markVerified ? nowIso : '',
      u.name,
      nowIso,
      prof.id
    );
  }

  // Optional initial client assignments (strictly clinic-scoped)
  const assignedClientIds = [];
  if (Array.isArray(b.client_ids) && b.client_ids.length && ['RBT', 'BCBA'].includes(role)) {
    const uniqCids = [...new Set(b.client_ids.map(Number).filter(Boolean))];
    uniqCids.forEach((cid) => {
      const cRow = get('SELECT id,clinic_id FROM clients WHERE id=?', cid);
      if (cRow && (u.role === 'SUPER_ADMIN' || (Number(cRow.clinic_id) || 1) === uClinic)) {
        if (!get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', cid, newId)) {
          run('INSERT INTO assignments VALUES(?,?)', cid, newId);
        }
        assignedClientIds.push(cid);
      }
    });
  }

  logAudit(u, {
    entity_type: 'staff_profile',
    entity_id: newId,
    action: 'CREATE_STAFF_MEMBER',
    details: `Created ${roleTemplate} team member ${cleanName} (${emailClean})${assignedClientIds.length ? ` · assigned ${assignedClientIds.length} client(s)` : ''}`
  });

  const hydrated = newUser ? hydrateStaffProfile(u, newUser, { includeAudit: false, includeDocuments: true }) : null;
  return {
    id: newId,
    name: cleanName,
    email: emailClean,
    role,
    role_template: roleTemplate,
    clinic_id: uClinic,
    assigned_client_ids: assignedClientIds,
    temp_password_generated: tempPasswordGenerated,
    profile: hydrated
  };
});

// sessions & timestamped session/behavior timeline
function startAppointment(u, b, p) {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const uClinic = getUserClinicId(u);
  assertClinicBaaExecuted(u, uClinic);
  let a = get('SELECT * FROM appointments WHERE id=?', +p.id);
  if (!a) {
    if (PRODUCTION_MODE || DB_ENGINE === 'postgres' || !ALLOW_CLIENT_VAULT) {
      bad(404, 'Appointment not found');
    }
    // Demo-only cold-container fallback: strictly verify client ownership BEFORE inserting any fallback records
    const today = new Date().toISOString().slice(0, 10);
    let fallbackCid = +(b && b.client_id) || 0;
    let clientRow = fallbackCid ? get('SELECT * FROM clients WHERE id=?', fallbackCid) : null;
    if (!clientRow && b && b.client_name && u.role !== 'RBT') {
      const cr = run('INSERT INTO clients(name,dob,diagnosis,guardian,school,emergency,insurance,reinforcers,sensory,triggers,communication,crisis_plan,clinic_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)',
        String(b.client_name).trim(), '', 'Autism Spectrum Disorder', '', 'Clinic', '', '', '', '', '', 'Vocal', '', uClinic);
      fallbackCid = Number(cr.lastInsertRowid);
      clientRow = get('SELECT * FROM clients WHERE id=?', fallbackCid);
    } else if (!clientRow) {
      const firstC = visibleClients(u)[0];
      if (!firstC) bad(404, 'Appointment not found');
      fallbackCid = firstC.id;
      clientRow = firstC;
    }
    clientOr403(u, fallbackCid);
    const ar = run('INSERT INTO appointments(client_id,user_id,start,end,role,setting) VALUES(?,?,?,?,?,?)',
      fallbackCid, +(b && b.user_id) || u.id, (b && b.start) || `${today}T09:00`, (b && b.end) || `${today}T12:00`, (b && b.role) || u.role, (b && b.setting) || 'Clinic');
    a = get('SELECT * FROM appointments WHERE id=?', Number(ar.lastInsertRowid));
  }
  const apptClient = get('SELECT id,clinic_id FROM clients WHERE id=?', a.client_id);
  if (!apptClient) bad(404, 'Client not found');
  if (u.role !== 'SUPER_ADMIN' && (Number(apptClient.clinic_id) || 1) !== uClinic) {
    bad(403, 'Not allowed to start sessions for another clinic');
  }
  // SECURITY: Only auto-link an RBT to a client if this appointment was explicitly assigned to THAT RBT;
  // otherwise enforce strict caseload isolation via clientOr403!
  if (u.role === 'RBT' && Number(a.user_id) === Number(u.id) && !get('SELECT 1 x FROM assignments WHERE client_id=? AND user_id=?', a.client_id, u.id)) {
    run('INSERT INTO assignments VALUES(?,?)', a.client_id, u.id);
  }
  clientOr403(u, a.client_id);
  const ex = get('SELECT * FROM sessions WHERE appointment_id=?', a.id);
  if (ex) {
    const existingStartEvt = get('SELECT * FROM session_events WHERE session_id=? AND event_type=?', ex.id, 'SESSION_START');
    return {
      id: ex.id,
      session_id: ex.id,
      client_id: a.client_id,
      start: ex.start,
      session_start_event: enrichSessionEvent(existingStartEvt),
      session_view: sessionView(u, ex.id)
    };
  }
  const recordedAt = new Date().toISOString();
  const observedAt = b && b.observed_at ? String(b.observed_at) : recordedAt;
  const r = run('INSERT INTO sessions(appointment_id,client_id,user_id,start) VALUES(?,?,?,?)', a.id, a.client_id, u.id, observedAt);
  const sid = Number(r.lastInsertRowid);
  const origStart = { event_type: 'SESSION_START', label: 'Session Started', start_ts: observedAt, observed_at: observedAt, recorded_at: recordedAt };
  const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    sid, a.client_id, u.id, 'SESSION_START', `Session Started (${a.setting || 'Clinic'})`, observedAt, observedAt, 0, observedAt, recordedAt, (b && b.notes) || '', JSON.stringify(origStart), '[]', JSON.stringify({ appointment_id: a.id, setting: a.setting || 'Clinic' }));
  logAudit(u, { client_id: a.client_id, session_id: sid, entity_type: 'session', entity_id: sid, action: 'START_SESSION', details: `Started session #${sid} at ${observedAt} (recorded ${recordedAt})` });
  const startEvent = enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', Number(seRes.lastInsertRowid)));
  return {
    id: sid,
    session_id: sid,
    client_id: a.client_id,
    start: observedAt,
    recorded_at: recordedAt,
    session_start_event: startEvent,
    session_view: sessionView(u, sid)
  };
}
const appointmentStartRoute = '/api/appointments/:id/start';
route('POST', appointmentStartRoute, (u, b, p) => clinicalTransaction(appointmentStartRoute, p.id, () => startAppointment(u, b, p)));

function buildSessionTimelineAndTraceability(s, behaviorEvents, abcLogs, trials) {
  const rawSessionEvents = all('SELECT * FROM session_events WHERE session_id=? ORDER BY id ASC', s.id).map(enrichSessionEvent);
  const timeline = [];
  const hasStartEvent = rawSessionEvents.some((e) => e.event_type === 'SESSION_START');
  if (!hasStartEvent && s.start) {
    timeline.push({
      id: `synth-start-${s.id}`,
      session_id: s.id,
      client_id: s.client_id,
      event_type: 'SESSION_START',
      category: 'session',
      label: 'Session Started',
      start_ts: s.start,
      end_ts: s.start,
      duration_sec: 0,
      observed_at: s.start,
      recorded_at: s.start,
      is_backdated: false,
      is_edited: false,
      source_table: 'sessions',
      source_id: s.id
    });
  }

  for (const se of rawSessionEvents) {
    // Skip duplicate behavior event rows if we already include behavior_events directly with richer detail
    if (se.meta && se.meta.source_table === 'behavior_events') continue;
    timeline.push({
      ...se,
      timeline_id: `SE-${se.id}`,
      raw_id: se.id,
      raw_table: 'session_events',
      ts: se.observed_at || se.start_ts || se.recorded_at,
      category: se.event_type.includes('BREAK') ? 'break' : se.event_type.includes('PAUSE') ? 'pause' : 'session',
      source_table: 'session_events',
      source_id: se.id
    });
  }

  for (const ev of behaviorEvents) {
    timeline.push({
      id: ev.id,
      timeline_id: `BEH-${ev.id}`,
      raw_id: ev.id,
      raw_table: 'behavior_events',
      ts: ev.observed_at || ev.ts,
      behavior_event_id: ev.id,
      session_id: s.id,
      client_id: s.client_id,
      event_type: ev.duration_sec > 0 ? 'DURATION_EPISODE' : 'BEHAVIOR_EVENT',
      category: 'behavior',
      label: `${ev.behavior_name || ev.behavior} (${ev.measurement_type})`,
      behavior_name: ev.behavior_name || ev.behavior,
      measurement_type: ev.measurement_type,
      count: ev.count,
      start_ts: ev.start_ts || ev.observed_at,
      end_ts: ev.end_ts || ev.observed_at,
      duration_sec: Number(ev.duration_sec) || 0,
      latency_sec: Number(ev.latency_sec) || 0,
      irt_sec: Number(ev.irt_sec) || 0,
      observed_at: ev.observed_at,
      recorded_at: ev.recorded_at,
      is_backdated: ev.is_backdated,
      is_edited: ev.is_edited,
      original_value: ev.original_value,
      edit_history: ev.edit_history,
      notes: ev.notes || '',
      source_table: 'behavior_events',
      source_id: ev.id
    });
  }

  for (const a of abcLogs) {
    timeline.push({
      id: `abc-${a.id}`,
      timeline_id: `ABC-${a.id}`,
      raw_id: a.id,
      raw_table: 'abc_logs',
      ts: a.observed_at || a.ts,
      abc_id: a.id,
      session_id: s.id,
      client_id: s.client_id,
      event_type: 'ABC_EVENT',
      category: 'abc',
      label: `ABC: ${a.antecedent} -> ${a.behavior} -> ${a.consequence} (${a.perceived_function})`,
      start_ts: a.start_ts || a.observed_at || a.ts,
      end_ts: a.end_ts || a.observed_at || a.ts,
      duration_sec: Number(a.duration_sec) || 0,
      observed_at: a.observed_at || a.ts,
      recorded_at: a.recorded_at || a.ts,
      is_backdated: (a.observed_at || a.ts) !== (a.recorded_at || a.ts),
      is_edited: false,
      notes: a.notes || '',
      source_table: 'abc_logs',
      source_id: a.id
    });
  }

  const hasEndEvent = rawSessionEvents.some((e) => e.event_type === 'SESSION_END');
  if (!hasEndEvent && s.end) {
    const sessDurSec = Math.max(0, Math.round((new Date(s.end).getTime() - new Date(s.start).getTime()) / 1000));
    timeline.push({
      id: `synth-end-${s.id}`,
      timeline_id: `SE-END-${s.id}`,
      raw_id: s.id,
      raw_table: 'sessions',
      ts: s.end,
      session_id: s.id,
      client_id: s.client_id,
      event_type: 'SESSION_END',
      category: 'session',
      label: `Session Ended (${s.units || 0} billable units)`,
      start_ts: s.start,
      end_ts: s.end,
      duration_sec: sessDurSec,
      observed_at: s.end,
      recorded_at: s.end,
      is_backdated: false,
      is_edited: false,
      source_table: 'sessions',
      source_id: s.id
    });
  }

  timeline.sort((a, b) => String(a.observed_at || a.start_ts || '').localeCompare(String(b.observed_at || b.start_ts || '')));

  const breakEvents = rawSessionEvents.filter((e) => e.event_type === 'BREAK_START' || e.event_type === 'BREAK_END');
  const pauseEvents = rawSessionEvents.filter((e) => e.event_type === 'PAUSE_START' || e.event_type === 'PAUSE_END');
  const totalBreakSec = Number(s.total_break_sec) || breakEvents.filter((e) => e.event_type === 'BREAK_END').reduce((acc, e) => acc + (Number(e.duration_sec) || 0), 0);
  const totalPauseSec = Number(s.total_pause_sec) || pauseEvents.filter((e) => e.event_type === 'PAUSE_END').reduce((acc, e) => acc + (Number(e.duration_sec) || 0), 0);
  const totalElapsedSec = s.end
    ? Math.max(1, Math.round((new Date(s.end).getTime() - new Date(s.start).getTime()) / 1000))
    : Math.max(60, Math.round((Date.now() - new Date(s.start).getTime()) / 1000));
  const netInstructionalSec = Math.max(0, totalElapsedSec - totalBreakSec - totalPauseSec);

  const durationBehaviorEvents = behaviorEvents.filter((e) => (Number(e.duration_sec) || 0) > 0);
  const totalBehaviorDurationSec = durationBehaviorEvents.reduce((acc, e) => acc + (Number(e.duration_sec) || 0), 0);
  const totalOccurrences = behaviorEvents.reduce((acc, e) => acc + (Number(e.count) || 1), 0);
  const ratePerHour = Number(((totalOccurrences / Math.max(0.25, totalElapsedSec / 3600))).toFixed(2));
  const backdatedEventsCount = behaviorEvents.filter((e) => e.is_backdated).length;
  const editedEventsCount = behaviorEvents.filter((e) => e.is_edited).length;

  const durationSummaryObj = {
    metric: 'Duration-Based Behavior Episodes',
    episodeCount: durationBehaviorEvents.length,
    totalDurationSec: totalBehaviorDurationSec,
    avgDurationSec: durationBehaviorEvents.length ? Math.round(totalBehaviorDurationSec / durationBehaviorEvents.length) : 0,
    sourceEventIds: [...durationBehaviorEvents.map((e) => `BEH-${e.id}`), ...durationBehaviorEvents.map((e) => e.id)],
    sourceEvents: durationBehaviorEvents.map((e) => ({
      id: e.id,
      timeline_id: `BEH-${e.id}`,
      behavior_name: e.behavior_name,
      start_ts: e.start_ts,
      end_ts: e.end_ts,
      duration_sec: e.duration_sec,
      observed_at: e.observed_at,
      recorded_at: e.recorded_at,
      is_edited: e.is_edited
    }))
  };

  const rateSummaryObj = {
    metric: 'Behavior Frequency & Rate per Hour',
    totalOccurrences,
    frequencyCount: totalOccurrences,
    ratePerHour,
    sourceEventIds: [...behaviorEvents.map((e) => `BEH-${e.id}`), ...behaviorEvents.map((e) => e.id)],
    sourceEvents: behaviorEvents.map((e) => ({
      id: e.id,
      timeline_id: `BEH-${e.id}`,
      behavior_name: e.behavior_name,
      measurement_type: e.measurement_type,
      count: e.count,
      duration_sec: e.duration_sec,
      observed_at: e.observed_at,
      recorded_at: e.recorded_at,
      is_edited: e.is_edited
    }))
  };

  const integritySummaryObj = {
    metric: 'Observed vs. Recorded Time Integrity',
    totalBehaviorEvents: behaviorEvents.length,
    backdatedCount: backdatedEventsCount,
    backdatedEventsCount,
    editedCount: editedEventsCount,
    editedEventsCount,
    sourceEventIds: [...behaviorEvents.filter((e) => e.is_backdated || e.is_edited).map((e) => `BEH-${e.id}`), ...behaviorEvents.filter((e) => e.is_backdated || e.is_edited).map((e) => e.id)]
  };

  const traceableSummary = {
    sessionTiming: {
      metric: 'Session Elapsed & Instructional Time',
      sessionStartTs: s.start,
      sessionEndTs: s.end || null,
      totalSessionSec: totalElapsedSec,
      totalElapsedSec,
      totalElapsedMinutes: Math.round(totalElapsedSec / 60),
      totalBreakSec,
      totalPauseSec,
      netInstructionalSec,
      netInstructionalMinutes: Math.max(1, Math.round(netInstructionalSec / 60)),
      sourceEventIds: [...rawSessionEvents.map((e) => `SE-${e.id}`), ...rawSessionEvents.map((e) => e.id)],
      sourceEvents: rawSessionEvents.map((e) => ({
        id: e.id,
        timeline_id: `SE-${e.id}`,
        event_type: e.event_type,
        label: e.label,
        start_ts: e.start_ts,
        end_ts: e.end_ts,
        duration_sec: e.duration_sec,
        observed_at: e.observed_at,
        recorded_at: e.recorded_at
      }))
    },
    breaksAndPauses: {
      metric: 'Breaks & Pauses',
      breaksCount: Number(s.breaks_count) || breakEvents.filter((e) => e.event_type === 'BREAK_START').length,
      pausesCount: Number(s.pauses_count) || pauseEvents.filter((e) => e.event_type === 'PAUSE_START').length,
      totalBreakSec,
      totalPauseSec,
      sourceEventIds: [...breakEvents, ...pauseEvents].flatMap((e) => [`SE-${e.id}`, e.id]),
      sourceEvents: [...breakEvents, ...pauseEvents].map((e) => ({
        id: e.id,
        timeline_id: `SE-${e.id}`,
        event_type: e.event_type,
        label: e.label,
        start_ts: e.start_ts,
        end_ts: e.end_ts,
        duration_sec: e.duration_sec,
        observed_at: e.observed_at,
        recorded_at: e.recorded_at
      }))
    },
    behaviorDuration: durationSummaryObj,
    behaviorDurationSummary: durationSummaryObj,
    behaviorFrequencyAndRate: rateSummaryObj,
    behaviorRateSummary: rateSummaryObj,
    observedVsRecorded: integritySummaryObj,
    integritySummary: integritySummaryObj
  };

  return { rawSessionEvents, timeline, traceableSummary };
}

function ensureSessionRecord(u, sid, b = {}, ctx = {}) {
  const numSid = +sid;
  if (!numSid || numSid >= 100000) bad(404, 'Not found');
  let s = get('SELECT * FROM sessions WHERE id=?', numSid);
  if (!s) {
    if (PRODUCTION_MODE || DB_ENGINE === 'postgres' || !ALLOW_CLIENT_VAULT) {
      bad(404, 'Session not found');
    }
    // Demo-only cold-container fallback: strictly verify client access BEFORE inserting any fallback records
    const today = new Date().toISOString().slice(0, 10);
    const nowIso = new Date().toISOString();
    const queryCid = +(ctx && ctx.query && ctx.query.client_id) || +(b && b.client_id) || 0;
    const apptMatch = get('SELECT * FROM appointments WHERE id=?', numSid);
    const fallbackClient = visibleClients(u)[0];
    const targetCid = queryCid || (apptMatch && apptMatch.client_id) || (fallbackClient && fallbackClient.id) || 0;
    if (!targetCid) bad(404, 'Session not found');
    clientOr403(u, targetCid);
    let appt = apptMatch && Number(apptMatch.client_id) === Number(targetCid)
      ? apptMatch
      : get('SELECT * FROM appointments WHERE client_id=? ORDER BY id DESC LIMIT 1', targetCid);
    if (!appt) {
      const ar = run('INSERT INTO appointments(client_id,user_id,start,end,role,setting) VALUES(?,?,?,?,?,?)',
        targetCid, (u && u.id) || 2, `${today}T09:00`, `${today}T12:00`, (u && u.role) || 'BCBA', (b && b.setting) || 'Clinic');
      appt = get('SELECT * FROM appointments WHERE id=?', Number(ar.lastInsertRowid));
    }
    run('INSERT INTO sessions(id,appointment_id,client_id,user_id,start) VALUES(?,?,?,?,?)',
      numSid, appt ? appt.id : 1, targetCid, (u && u.id) || 2, nowIso);
    s = get('SELECT * FROM sessions WHERE id=?', numSid);
  }
  return s;
}

function computeSessionKpis(s, goals = [], behaviorEvents = [], sessionTrials = [], abcLogs = []) {
  // 1. Behavior Events: strictly count recorded frequency occurrences during this session.
  // Never count behavior target definitions; keep duration, latency, interval, intensity, and ABC separate.
  let frequencyOccurrences = 0;
  let durationEpisodes = 0;
  let latencyEpisodes = 0;
  let intervalObservations = 0;
  let intensityRatings = 0;
  (behaviorEvents || []).forEach((ev) => {
    const mt = String(ev.measurement_type || 'frequency').toLowerCase();
    if (mt === 'frequency' || mt === 'rate') {
      frequencyOccurrences += Math.max(1, Number(ev.count) || 1);
    } else if (mt === 'duration' || mt === 'irt') {
      durationEpisodes += 1;
    } else if (mt === 'latency') {
      latencyEpisodes += 1;
    } else if (mt === 'partial_interval' || mt === 'whole_interval' || mt === 'mts') {
      intervalObservations += Math.max(1, Number(ev.interval_total) || 1);
    } else if (mt === 'intensity') {
      intensityRatings += 1;
    }
  });

  // 2. Skill Trials: distinguish completed scored, unscored (N/A), independent, prompted, and incorrect/error
  let independentTrials = 0;
  let promptedTrials = 0;
  let incorrectTrials = 0;
  let unscoredTrials = 0;
  const promptedCodes = new Set(['V', 'G', 'Vi', 'M', 'PP', 'P']);
  const errorCodes = new Set(['INC', 'N']);
  (sessionTrials || []).forEach((t) => {
    const lvl = String(t.level || '').trim();
    if (lvl === 'NA') {
      unscoredTrials += 1;
    } else if (lvl === 'I') {
      independentTrials += 1;
    } else if (promptedCodes.has(lvl)) {
      promptedTrials += 1;
    } else if (errorCodes.has(lvl)) {
      incorrectTrials += 1;
    } else if (lvl) {
      promptedTrials += 1;
    }
  });
  const completedScoredTrials = independentTrials + promptedTrials + incorrectTrials;
  const rawTrialsCount = completedScoredTrials + unscoredTrials;
  const plannedTrials = (goals || []).reduce((acc, g) => acc + (Number(g.planned_trials) || 10), 0);
  const skillTrialsDisplay = plannedTrials > 0 ? `${completedScoredTrials}/${plannedTrials}` : String(completedScoredTrials);

  // 3. Independent Responses: independent scored ÷ all completed scored × 100
  // Exclude incomplete/unscored (N/A) trials; return null/'—' when no scored trials exist.
  const hasScoredTrials = completedScoredTrials > 0;
  const independentPct = hasScoredTrials ? Math.round((independentTrials / completedScoredTrials) * 100) : null;
  const independentDisplay = hasScoredTrials ? `${independentPct}%` : '—';

  // 4. Breaks / Pauses: keep categories distinct and consistent
  const breaksCount = Number(s && s.breaks_count) || 0;
  const pausesCount = Number(s && s.pauses_count) || 0;
  const breaksAndPausesCount = breaksCount + pausesCount;
  const breakActive = Boolean(s && s.break_started_at && !s.end);
  const pauseActive = Boolean(s && s.pause_started_at && !s.end);

  // 5. Active Elapsed & Billable Time (stops accumulating while Paused)
  const startMs = s && s.start ? new Date(s.start).getTime() : Date.now();
  const basePauseSec = Number(s && s.total_pause_sec) || 0;
  const baseBreakSec = Number(s && s.total_break_sec) || 0;
  const effectiveNowMs = s && s.end
    ? new Date(s.end).getTime()
    : (pauseActive && s.pause_started_at ? new Date(s.pause_started_at).getTime() : Date.now());
  const rawElapsedSec = Math.max(0, Math.round((effectiveNowMs - startMs) / 1000));
  const activeDurationSec = Math.max(0, rawElapsedSec - basePauseSec);
  const activeMinutes = Math.floor(activeDurationSec / 60);
  const billableUnits = s && s.end && s.units !== undefined && s.units !== null
    ? Number(s.units)
    : G.calcUnits(activeMinutes);
  const billableMinutes = billableUnits * 15;

  return {
    behaviorEventsCount: frequencyOccurrences,
    frequencyOccurrences,
    otherMeasures: {
      durationEpisodes,
      latencyEpisodes,
      intervalObservations,
      intensityRatings,
      abcLogsCount: (abcLogs || []).length
    },
    skillTrialsCompleted: completedScoredTrials,
    skillTrialsPlanned: plannedTrials,
    skillTrialsUnscored: unscoredTrials,
    skillTrialsRaw: rawTrialsCount,
    skillTrialsDisplay,
    independentTrials,
    promptedTrials,
    incorrectTrials,
    hasScoredTrials,
    independentPct,
    independentDisplay,
    breaksCount,
    pausesCount,
    breaksAndPausesCount,
    breakActive,
    pauseActive,
    totalPauseSec: basePauseSec,
    totalBreakSec: baseBreakSec,
    activeDurationSec,
    billableUnits,
    billableMinutes
  };
}

function sessionView(u, sid, b = {}, ctx = {}) {
  const s = ensureSessionRecord(u, sid, b, ctx);
  if (!s) bad(404, 'Not found');
  let client = get('SELECT * FROM clients WHERE id=?', s.client_id);
  if (!client) {
    client = get('SELECT * FROM clients ORDER BY id DESC LIMIT 1') || get('SELECT * FROM clients WHERE id=1');
    if (client && s.client_id !== client.id) {
      run('UPDATE sessions SET client_id=? WHERE id=?', client.id, s.id);
      s.client_id = client.id;
    }
  }
  // SECURITY: Strictly enforce caseload & clinic isolation without auto-assigning RBTs to arbitrary clients
  clientOr403(u, s.client_id);
  const allGoals = all('SELECT * FROM goals WHERE client_id=?', s.client_id).map((g) => ({
    ...goalProgress(g),
    summary: G.summarize(all('SELECT id, level, trial_type, notes, ts, observed_at, recorded_at FROM trials WHERE session_id=? AND goal_id=?', s.id, g.id), g.scoring_rule || 'independent_only')
  }));
  const goals = allGoals.filter((g) => g.status === 'active' || g.status === 'revised');
  const plans = all('SELECT * FROM plans WHERE client_id=? AND status=\'approved\'', s.client_id).map((x) => ({ ...x, data: parse(x.data) }));
  const stories = all('SELECT * FROM stories WHERE client_id=? AND status IN (\'approved\',\'shared\')', s.client_id).map(hydrateStoryRecord);
  const appt = get('SELECT * FROM appointments WHERE id=?', s.appointment_id);
  const abcLogs = all('SELECT * FROM abc_logs WHERE session_id=? ORDER BY id DESC', s.id);
  const allClientBehEvents = all('SELECT * FROM behavior_events WHERE client_id=? ORDER BY id DESC', s.client_id).map(enrichBehaviorEvent);
  const behaviorPrograms = all('SELECT * FROM behavior_programs WHERE client_id=?', s.client_id).map((bp) =>
    enrichBehaviorProgram(bp, allClientBehEvents, abcLogs)
  );
  const behaviorEvents = all('SELECT * FROM behavior_events WHERE session_id=? ORDER BY id DESC', s.id).map(enrichBehaviorEvent);
  const elapsedMinutes = s.end ? Math.max(1, Math.round((new Date(s.end) - new Date(s.start)) / 60000)) : Math.max(15, Math.round((Date.now() - new Date(s.start)) / 60000));
  const behaviorSummary = G.summarizeBehaviorEvents(behaviorEvents, elapsedMinutes);
  const sessionTrials = all('SELECT * FROM trials WHERE session_id=? ORDER BY id DESC', s.id);
  const { rawSessionEvents: sessionEvents, timeline: sessionTimeline, traceableSummary } = buildSessionTimelineAndTraceability(s, behaviorEvents, abcLogs, sessionTrials);
  const taskAnalyses = all('SELECT * FROM task_analyses WHERE client_id=?', s.client_id).map((ta) => {
    const steps = parse(ta.steps_json) || [];
    const rawLogs = parse(ta.logs_json) || [];
    const history = rawLogs.map((l) => ({
      ...l,
      indepCount: l.indepCount ?? l.indepSteps ?? 0,
      indepPct: l.indepPct ?? l.pct ?? 0,
      pct: l.pct ?? l.indepPct ?? 0,
      results: l.results || (Array.isArray(l.stepResults) ? steps.map((st, idx) => ({ step: st, status: l.stepResults[idx] || 'I' })) : [])
    }));
    return {
      ...ta,
      steps,
      logs: history,
      history
    };
  });
  const auditLogs = all('SELECT * FROM audit_logs WHERE session_id=? ORDER BY id DESC', s.id);

  // Calculate Data Completeness % across active skill goals
  const goalsWithData = goals.filter((g) => g.summary && (g.summary.rawTotal > 0)).length;
  const dataCompleteness = {
    recordedPrograms: goalsWithData,
    totalPrograms: goals.length,
    pct: goals.length ? Math.round((goalsWithData / goals.length) * 100) : 100,
    numDenom: `${goalsWithData}/${goals.length}`
  };
  const totalSkillTrials = goals.reduce((acc, g) => acc + ((g.summary && g.summary.rawTotal) || 0), 0);
  const totalBehaviorsToday = (behaviorSummary && behaviorSummary.totalEvents) || behaviorEvents.reduce((acc, ev) => acc + (Number(ev.count) || 1), 0);
  const breaksCount = Number(s.breaks_count) || 0;
  const breakActive = Boolean(s.break_started_at && !s.end);
  const pausesCount = Number(s.pauses_count) || 0;
  const pauseActive = Boolean(s.pause_started_at && !s.end);
  const sessionKpis = computeSessionKpis(s, goals, behaviorEvents, sessionTrials, abcLogs);

  return {
    session: s,
    client,
    goals,
    allGoals,
    goalsByDomain: summarizeGoalsByDomain(goals),
    plans,
    stories,
    appt,
    abcLogs,
    behaviorPrograms,
    behaviorEvents,
    behaviorSummary,
    sessionEvents,
    sessionTimeline,
    traceableSummary,
    taskAnalyses,
    auditLogs,
    dataCompleteness,
    sessionKpis,
    totalSkillTrials,
    totalBehaviorsToday,
    breaksCount,
    breakActive,
    breakStartedAt: s.break_started_at || '',
    pausesCount,
    pauseActive,
    pauseStartedAt: s.pause_started_at || '',
    totalBreakSec: Number(s.total_break_sec) || 0,
    totalPauseSec: Number(s.total_pause_sec) || 0
  };
}
route('GET', '/api/sessions/active', (u) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  return { sessions: listOpenSessionsForUser(u) };
});
route('GET', '/api/sessions/:id', (u, b, p, ctx) => { if (u.role === 'PARENT') bad(403, 'Not allowed'); return sessionView(u, p.id, b, ctx); });
route('GET', '/api/sessions/:id/timeline', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const v = sessionView(u, p.id, b, ctx);
  return {
    session_id: v.session.id,
    client_id: v.session.client_id,
    timeline: v.sessionTimeline,
    sessionTimeline: v.sessionTimeline,
    sessionEvents: v.sessionEvents,
    behaviorEvents: v.behaviorEvents,
    traceableSummary: v.traceableSummary,
    behaviorSummary: v.behaviorSummary
  };
});
route('POST', '/api/sessions/:id/breaks', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  const action = String(b.action || 'start').toLowerCase();
  const recordedAt = new Date().toISOString();
  const observedAt = b.observed_at ? String(b.observed_at) : recordedAt;
  let nextCount = Number(s.breaks_count) || 0;
  let nextStartedAt = s.break_started_at || '';
  let totalBreakSec = Number(s.total_break_sec) || 0;
  let createdEvent = null;

  if (action === 'end' || action === 'stop') {
    const startTs = b.start_ts || nextStartedAt || observedAt;
    const endTs = b.end_ts || observedAt;
    const durSec = b.duration_sec !== undefined ? +b.duration_sec : (startTs ? Math.max(1, Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 1000)) : 0);
    if (nextCount === 0) nextCount = 1;
    nextStartedAt = '';
    totalBreakSec += durSec;
    run('UPDATE sessions SET breaks_count=?, break_started_at=?, total_break_sec=? WHERE id=?', nextCount, nextStartedAt, totalBreakSec, s.id);
    const orig = { event_type: 'BREAK_END', label: `Break #${nextCount} Ended (${durSec}s)`, start_ts: startTs, end_ts: endTs, duration_sec: durSec, observed_at: observedAt, recorded_at: recordedAt };
    const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.client_id, u.id, 'BREAK_END', orig.label, startTs, endTs, durSec, observedAt, recordedAt, b.notes || '', JSON.stringify(orig), '[]', JSON.stringify({ break_number: nextCount }));
    createdEvent = enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', Number(seRes.lastInsertRowid)));
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_break', entity_id: s.id, action: 'END_BREAK', details: `Ended session break #${nextCount} (${durSec}s duration) · Total breaks: ${nextCount}` });
  } else {
    nextCount += 1;
    nextStartedAt = b.start_ts || observedAt;
    run('UPDATE sessions SET breaks_count=?, break_started_at=? WHERE id=?', nextCount, nextStartedAt, s.id);
    const orig = { event_type: 'BREAK_START', label: `Break #${nextCount} Started`, start_ts: nextStartedAt, end_ts: '', duration_sec: 0, observed_at: observedAt, recorded_at: recordedAt };
    const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.client_id, u.id, 'BREAK_START', orig.label, nextStartedAt, '', 0, observedAt, recordedAt, b.notes || '', JSON.stringify(orig), '[]', JSON.stringify({ break_number: nextCount }));
    createdEvent = enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', Number(seRes.lastInsertRowid)));
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_break', entity_id: s.id, action: 'START_BREAK', details: `Started session break #${nextCount} at ${nextStartedAt.slice(11, 19)}` });
  }
  return { ok: true, breaks_count: nextCount, break_active: Boolean(nextStartedAt), break_started_at: nextStartedAt, total_break_sec: totalBreakSec, event: createdEvent, session_event: createdEvent };
});

route('POST', '/api/sessions/:id/pause', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (s.end) bad(400, 'Session already ended');
  const action = String(b.action || (s.pause_started_at ? 'end' : 'start')).toLowerCase();
  const recordedAt = new Date().toISOString();
  const observedAt = b.observed_at ? String(b.observed_at) : recordedAt;
  const pauseReason = String(b.reason || b.notes || '').trim();
  let nextCount = Number(s.pauses_count) || 0;
  let nextStartedAt = s.pause_started_at || '';
  let totalPauseSec = Number(s.total_pause_sec) || 0;
  let createdEvent = null;

  if (action === 'end' || action === 'stop' || action === 'resume') {
    if (!nextStartedAt && !b.start_ts && b.duration_sec === undefined) {
      // Idempotent resume — never create duplicate pause time
      return { ok: true, already_resumed: true, pauses_count: nextCount, pause_active: false, pause_started_at: '', total_pause_sec: totalPauseSec, event: null, session_event: null };
    }
    const startTs = b.start_ts || nextStartedAt || observedAt;
    const endTs = b.end_ts || observedAt;
    const durSec = b.duration_sec !== undefined ? Math.max(0, +b.duration_sec) : (startTs ? Math.max(1, Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 1000)) : 0);
    if (nextCount === 0) nextCount = 1;
    nextStartedAt = '';
    totalPauseSec += durSec;
    run('UPDATE sessions SET pauses_count=?, pause_started_at=?, total_pause_sec=? WHERE id=?', nextCount, nextStartedAt, totalPauseSec, s.id);
    const orig = { event_type: 'PAUSE_END', label: `Session Resumed from Pause #${nextCount} (${durSec}s)`, start_ts: startTs, end_ts: endTs, duration_sec: durSec, observed_at: observedAt, recorded_at: recordedAt };
    const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.client_id, u.id, 'PAUSE_END', orig.label, startTs, endTs, durSec, observedAt, recordedAt, pauseReason, JSON.stringify(orig), '[]', JSON.stringify({ pause_number: nextCount, reason: pauseReason }));
    createdEvent = enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', Number(seRes.lastInsertRowid)));
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_pause', entity_id: s.id, action: 'END_PAUSE', details: `Resumed session from pause #${nextCount} (${durSec}s duration)` });
  } else {
    if (nextStartedAt) {
      // Already paused — idempotent so we do not duplicate pause events
      return { ok: true, already_paused: true, pauses_count: nextCount, pause_active: true, pause_started_at: nextStartedAt, total_pause_sec: totalPauseSec, event: null, session_event: null };
    }
    nextCount += 1;
    nextStartedAt = b.start_ts || observedAt;
    run('UPDATE sessions SET pauses_count=?, pause_started_at=? WHERE id=?', nextCount, nextStartedAt, s.id);
    const reasonSuffix = pauseReason ? ` — ${pauseReason}` : '';
    const orig = { event_type: 'PAUSE_START', label: `Session Paused #${nextCount}${reasonSuffix}`, start_ts: nextStartedAt, end_ts: '', duration_sec: 0, observed_at: observedAt, recorded_at: recordedAt };
    const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.client_id, u.id, 'PAUSE_START', orig.label, nextStartedAt, '', 0, observedAt, recordedAt, pauseReason, JSON.stringify(orig), '[]', JSON.stringify({ pause_number: nextCount, reason: pauseReason }));
    createdEvent = enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', Number(seRes.lastInsertRowid)));
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_pause', entity_id: s.id, action: 'START_PAUSE', details: `Paused session #${nextCount} at ${nextStartedAt.slice(11, 19)}${reasonSuffix}` });
  }
  return { ok: true, pauses_count: nextCount, pause_active: Boolean(nextStartedAt), pause_started_at: nextStartedAt, total_pause_sec: totalPauseSec, event: createdEvent, session_event: createdEvent };
});

route('PUT', '/api/sessions/:id/meta', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  run('UPDATE sessions SET attendance_status=?, barriers=? WHERE id=?', b.attendance_status || s.attendance_status || 'Completed', b.barriers ?? s.barriers ?? '', s.id);
  logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session', entity_id: s.id, action: 'UPDATE_SESSION_META', details: `Attendance: ${b.attendance_status || 'Completed'} · Barriers: ${b.barriers || 'None'}` });
  return {};
});
route('POST', '/api/sessions/:id/trials', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (s.end) bad(400, 'Session ended'); if (!G.LEVELS[b.level]) bad(400, 'Bad level');
  const recordedAt = new Date().toISOString();
  const observedAt = b.observed_at || b.ts || recordedAt;
  const orig = { goal_id: +b.goal_id, level: b.level, trial_type: b.trial_type || 'acquisition', observed_at: observedAt, recorded_at: recordedAt, notes: b.notes || '' };
  const r = run('INSERT INTO trials(session_id,goal_id,level,ts,trial_type,notes,user_id,observed_at,recorded_at,original_value_json,edit_history_json) VALUES(?,?,?,?,?,?,?,?,?,?,?)',
    s.id, +b.goal_id, b.level, observedAt, b.trial_type || 'acquisition', b.notes || '', u.id, observedAt, recordedAt, JSON.stringify(orig), '[]');
  return { id: Number(r.lastInsertRowid), observed_at: observedAt, recorded_at: recordedAt };
});
function removeLinkedSessionTimelineEvents(sessionId, sourceTable, sourceId) {
  const rows = all('SELECT id, meta_json FROM session_events WHERE session_id=?', +sessionId);
  rows.forEach((se) => {
    const meta = parse(se.meta_json) || {};
    if (meta.source_table === sourceTable && Number(meta.source_id) === Number(sourceId)) {
      run('DELETE FROM session_events WHERE id=?', se.id);
    }
  });
}

route('DELETE', '/api/sessions/:id/trials/last', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (s.end) bad(400, 'Session ended');
  const targetTrialId = +(ctx && ctx.query && ctx.query.trial_id) || +(b && b.trial_id) || 0;
  const targetGoalId = +(ctx && ctx.query && ctx.query.goal_id) || +(b && b.goal_id) || 0;
  let t = null;
  if (targetTrialId) {
    t = get('SELECT * FROM trials WHERE session_id=? AND id=?', s.id, targetTrialId);
  } else if (targetGoalId) {
    t = get('SELECT * FROM trials WHERE session_id=? AND goal_id=? ORDER BY id DESC LIMIT 1', s.id, targetGoalId);
  } else {
    t = get('SELECT * FROM trials WHERE session_id=? ORDER BY id DESC LIMIT 1', s.id);
  }
  if (t) {
    run('DELETE FROM trials WHERE id=?', t.id);
    const g = get('SELECT title FROM goals WHERE id=?', t.goal_id);
    const gTitle = (g && g.title) || `Goal #${t.goal_id}`;
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'trial', entity_id: t.id, action: 'UNDO_TRIAL', details: `Undid trial #${t.id} (${gTitle}, Response: ${t.level})` });
    return { ok: true, undone: t, undone_type: 'trial', undone_label: `${gTitle} (${t.level})` };
  }
  return { ok: true, undone: null };
});
route('POST', '/api/sessions/:id/behavior-events', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  return insertBehaviorEventWithTimeline(u, s.client_id, s.id, b);
});
route('DELETE', '/api/sessions/:id/behavior-events/last', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  const targetEventId = +(ctx && ctx.query && ctx.query.event_id) || +(b && b.event_id) || 0;
  const targetBehId = +(ctx && ctx.query && ctx.query.behavior_id) || +(b && b.behavior_id) || 0;
  let ev = null;
  if (targetEventId) {
    ev = get('SELECT * FROM behavior_events WHERE session_id=? AND id=?', s.id, targetEventId);
  } else if (targetBehId) {
    const bp = get('SELECT name FROM behavior_programs WHERE id=?', targetBehId);
    const sessEvents = all('SELECT * FROM behavior_events WHERE session_id=? ORDER BY id DESC', s.id);
    ev = sessEvents.find((e) => Number(e.behavior_id) === targetBehId || (bp && e.behavior_name === bp.name)) || null;
  } else {
    ev = get('SELECT * FROM behavior_events WHERE session_id=? ORDER BY id DESC LIMIT 1', s.id);
  }
  if (ev) {
    run('DELETE FROM behavior_events WHERE id=?', ev.id);
    removeLinkedSessionTimelineEvents(s.id, 'behavior_events', ev.id);
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'behavior_event', entity_id: ev.id, action: 'UNDO_BEHAVIOR_EVENT', details: `Undid behavior observation #${ev.id} (${ev.behavior_name}, ${ev.measurement_type})` });
    return { ok: true, undone: ev, undone_type: 'behavior_event', undone_label: `${ev.behavior_name} (${ev.measurement_type})` };
  }
  return { ok: true, undone: null };
});

route('POST', '/api/sessions/:id/undo', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (s.end) bad(400, 'Session ended');

  const targetTable = String((b && b.target_table) || '').toLowerCase();
  const targetId = +((b && b.target_id) || 0);

  const undoBehaviorRow = (ev) => {
    run('DELETE FROM behavior_events WHERE id=?', ev.id);
    removeLinkedSessionTimelineEvents(s.id, 'behavior_events', ev.id);
    const lbl = `${ev.behavior_name || 'Behavior'} (${ev.measurement_type || 'frequency'})`;
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'behavior_event', entity_id: ev.id, action: 'UNDO_BEHAVIOR_EVENT', details: `Undid behavior observation #${ev.id} (${lbl})` });
    return { ok: true, undone_type: 'behavior_event', undone_label: lbl, undone: ev };
  };

  const undoTrialRow = (t) => {
    run('DELETE FROM trials WHERE id=?', t.id);
    const g = get('SELECT title FROM goals WHERE id=?', t.goal_id);
    const gTitle = (g && g.title) || `Goal #${t.goal_id}`;
    const lbl = `${gTitle} (Trial: ${t.level})`;
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'trial', entity_id: t.id, action: 'UNDO_TRIAL', details: `Undid trial #${t.id} (${lbl})` });
    return { ok: true, undone_type: 'trial', undone_label: lbl, undone: t };
  };

  const undoAbcRow = (abc) => {
    run('DELETE FROM abc_logs WHERE id=?', abc.id);
    removeLinkedSessionTimelineEvents(s.id, 'abc_logs', abc.id);
    const lbl = `ABC Record: ${abc.behavior || 'Behavior'}`;
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'abc_log', entity_id: abc.id, action: 'UNDO_ABC_LOG', details: `Undid ABC record #${abc.id} (${lbl})` });
    return { ok: true, undone_type: 'abc_log', undone_label: lbl, undone: abc };
  };

  const undoSessionEventRow = (se) => {
    run('DELETE FROM session_events WHERE id=?', se.id);
    if (se.event_type === 'BREAK_START') {
      const nextBreaks = Math.max(0, (Number(s.breaks_count) || 1) - 1);
      run('UPDATE sessions SET breaks_count=?, break_started_at=? WHERE id=?', nextBreaks, '', s.id);
    } else if (se.event_type === 'BREAK_END') {
      const nextTotalBreak = Math.max(0, (Number(s.total_break_sec) || 0) - (Number(se.duration_sec) || 0));
      run('UPDATE sessions SET break_started_at=?, total_break_sec=? WHERE id=?', se.start_ts || '', nextTotalBreak, s.id);
    } else if (se.event_type === 'PAUSE_START') {
      const nextPauses = Math.max(0, (Number(s.pauses_count) || 1) - 1);
      run('UPDATE sessions SET pauses_count=?, pause_started_at=? WHERE id=?', nextPauses, '', s.id);
    } else if (se.event_type === 'PAUSE_END') {
      const nextTotalPause = Math.max(0, (Number(s.total_pause_sec) || 0) - (Number(se.duration_sec) || 0));
      run('UPDATE sessions SET pause_started_at=?, total_pause_sec=? WHERE id=?', se.start_ts || '', nextTotalPause, s.id);
    }
    const lbl = se.label || se.event_type;
    logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_event', entity_id: se.id, action: 'UNDO_SESSION_EVENT', details: `Undid session event #${se.id} (${lbl})` });
    return { ok: true, undone_type: 'session_event', undone_label: lbl, undone: se };
  };

  if (targetTable && targetId) {
    if (targetTable === 'behavior_events') {
      const ev = get('SELECT * FROM behavior_events WHERE session_id=? AND id=?', s.id, targetId);
      if (ev) return undoBehaviorRow(ev);
    } else if (targetTable === 'trials') {
      const t = get('SELECT * FROM trials WHERE session_id=? AND id=?', s.id, targetId);
      if (t) return undoTrialRow(t);
    } else if (targetTable === 'abc_logs') {
      const abc = get('SELECT * FROM abc_logs WHERE session_id=? AND id=?', s.id, targetId);
      if (abc) return undoAbcRow(abc);
    } else if (targetTable === 'session_events') {
      const se = get('SELECT * FROM session_events WHERE session_id=? AND id=?', s.id, targetId);
      if (se && !['SESSION_START', 'SESSION_END'].includes(se.event_type)) return undoSessionEventRow(se);
    }
  }

  // Otherwise pick the most recently recorded data collection action in this session
  const candidates = [];
  const lastBeh = get('SELECT * FROM behavior_events WHERE session_id=? ORDER BY id DESC LIMIT 1', s.id);
  if (lastBeh) candidates.push({ ts: lastBeh.recorded_at || lastBeh.observed_at || lastBeh.ts || '', fn: () => undoBehaviorRow(lastBeh) });
  const lastTrial = get('SELECT * FROM trials WHERE session_id=? ORDER BY id DESC LIMIT 1', s.id);
  if (lastTrial) candidates.push({ ts: lastTrial.recorded_at || lastTrial.observed_at || lastTrial.ts || '', fn: () => undoTrialRow(lastTrial) });
  const lastAbc = get('SELECT * FROM abc_logs WHERE session_id=? ORDER BY id DESC LIMIT 1', s.id);
  if (lastAbc) candidates.push({ ts: lastAbc.recorded_at || lastAbc.observed_at || lastAbc.ts || '', fn: () => undoAbcRow(lastAbc) });
  const breakPauseEvents = all('SELECT * FROM session_events WHERE session_id=? ORDER BY id DESC', s.id)
    .filter((se) => ['BREAK_START', 'BREAK_END', 'PAUSE_START', 'PAUSE_END'].includes(se.event_type));
  if (breakPauseEvents.length) {
    const lastBp = breakPauseEvents[0];
    candidates.push({ ts: lastBp.recorded_at || lastBp.observed_at || lastBp.start_ts || '', fn: () => undoSessionEventRow(lastBp) });
  }

  if (!candidates.length) {
    return { ok: true, undone: null, undone_type: 'none', undone_label: 'Nothing to undo yet in this session' };
  }
  candidates.sort((a, b) => String(b.ts).localeCompare(String(a.ts)));
  return candidates[0].fn();
});
route('POST', '/api/sessions/:id/abc', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (!b.behavior) bad(400, 'Behavior required');
  const recordedAt = new Date().toISOString();
  const observedAt = b.observed_at || b.ts || recordedAt;
  const startTs = b.start_ts || '';
  const endTs = b.end_ts || '';
  let durSec = +b.duration_sec || 0;
  if (!durSec && startTs && endTs) {
    const d = Math.round((new Date(endTs).getTime() - new Date(startTs).getTime()) / 1000);
    if (d > 0) durSec = d;
  }
  const orig = {
    antecedent: b.antecedent || 'Unspecified',
    behavior: b.behavior,
    consequence: b.consequence || 'Prompted replacement',
    perceived_function: b.perceived_function || 'Escape',
    duration_sec: durSec,
    start_ts: startTs,
    end_ts: endTs,
    observed_at: observedAt,
    recorded_at: recordedAt,
    intensity: b.intensity || 'Moderate',
    notes: b.notes || ''
  };
  const r = run('INSERT INTO abc_logs(client_id,session_id,user_id,ts,antecedent,behavior,consequence,perceived_function,notes,setting,activity,people_present,intensity,duration_sec,start_ts,end_ts,observed_at,recorded_at,original_value_json,edit_history_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    s.client_id, s.id, u.id, observedAt, b.antecedent || 'Unspecified', b.behavior, b.consequence || 'Prompted replacement', b.perceived_function || 'Escape', b.notes || '',
    b.setting || 'School', b.activity || 'Structured Tabletop', b.people_present || 'RBT, Peer', b.intensity || 'Moderate', durSec,
    startTs, endTs, observedAt, recordedAt, JSON.stringify(orig), '[]');
  const abcId = Number(r.lastInsertRowid);
  run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    s.id, s.client_id, u.id, 'ABC_EVENT', `ABC: ${b.antecedent || 'Unspecified'} -> ${b.behavior} -> ${b.consequence || 'Prompted replacement'}`,
    startTs || observedAt, endTs || observedAt, durSec, observedAt, recordedAt, b.notes || '', JSON.stringify({ abc_id: abcId, ...orig }), '[]', JSON.stringify({ source_table: 'abc_logs', source_id: abcId, behavior_id: b.behavior_id ? +b.behavior_id : null, linked_behavior_event_id: b.linked_behavior_event_id ? +b.linked_behavior_event_id : null }));
  logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'abc_log', entity_id: abcId, action: 'LOG_ABC', details: `ABC logged for ${b.behavior} (${b.perceived_function || 'Escape'})` });
  return { id: abcId, observed_at: observedAt, recorded_at: recordedAt, duration_sec: durSec };
});
route('POST', '/api/sessions/:id/tokens', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (s.end) bad(400, 'Session ended');
  const recordedAt = new Date().toISOString();
  const tokensEarned = Math.max(0, Number(b.tokens_earned) || 0);
  const targetTokens = Math.max(1, Number(b.target_tokens) || 5);
  const trigger = String(b.trigger || 'manual_override');
  const reward = String(b.reward || 'Reinforcer');
  const theme = String(b.theme || 'Space Rocket');
  const isReset = trigger === 'reset';
  const label = isReset
    ? `Token Board Reset (${theme} · 0/${targetTokens})`
    : `Token ${tokensEarned}/${targetTokens} Earned (${theme} · ${trigger === 'auto_independent_trial' ? 'Auto on Independent Trial' : 'Manual Delivery'})`;
  const orig = { event_type: isReset ? 'TOKEN_RESET' : 'TOKEN_EARNED', tokens_earned: tokensEarned, target_tokens: targetTokens, trigger, reward, theme, triggered_by: u.name, recorded_at: recordedAt };
  const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    s.id, s.client_id, u.id, orig.event_type, label, recordedAt, recordedAt, 0, recordedAt, recordedAt, b.notes || '', JSON.stringify(orig), '[]', JSON.stringify({ trigger, tokens_earned: tokensEarned, target_tokens: targetTokens, reward, theme, triggered_by: u.name }));
  logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'token_board', entity_id: Number(seRes.lastInsertRowid), action: orig.event_type, details: `${label} by ${u.name}` });
  return { ok: true, id: Number(seRes.lastInsertRowid), tokens_earned: tokensEarned, target_tokens: targetTokens, trigger, recorded_at: recordedAt };
});
route('POST', '/api/sessions/:id/end', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id); if (u.role === 'PARENT') bad(403, 'Not allowed');
  if (s.end) {
    const existingEndEvt = get('SELECT * FROM session_events WHERE session_id=? AND event_type=?', s.id, 'SESSION_END');
    const existingView = sessionView(u, s.id, b, ctx);
    return { ok: true, units: s.units, end: s.end, session_end_event: enrichSessionEvent(existingEndEvt), sessionKpis: existingView.sessionKpis, session_view: existingView };
  }
  const recordedAt = new Date().toISOString();
  const observedEnd = (b && (b.observed_at || b.end_ts)) ? String(b.observed_at || b.end_ts) : recordedAt;
  const endDt = new Date(observedEnd);
  let finalTotalPauseSec = Number(s.total_pause_sec) || 0;
  let finalTotalBreakSec = Number(s.total_break_sec) || 0;
  if (s.pause_started_at) {
    const pDur = Math.max(0, Math.round((endDt.getTime() - new Date(s.pause_started_at).getTime()) / 1000));
    finalTotalPauseSec += pDur;
    const pOrig = { event_type: 'PAUSE_END', label: `Pause Closed on Session End (${pDur}s)`, start_ts: s.pause_started_at, end_ts: observedEnd, duration_sec: pDur, observed_at: observedEnd, recorded_at: recordedAt };
    run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.client_id, u.id, 'PAUSE_END', pOrig.label, s.pause_started_at, observedEnd, pDur, observedEnd, recordedAt, 'Auto-closed when session ended', JSON.stringify(pOrig), '[]', JSON.stringify({ auto_closed: true }));
  }
  if (s.break_started_at) {
    const bDur = Math.max(0, Math.round((endDt.getTime() - new Date(s.break_started_at).getTime()) / 1000));
    finalTotalBreakSec += bDur;
    const bOrig = { event_type: 'BREAK_END', label: `Break Closed on Session End (${bDur}s)`, start_ts: s.break_started_at, end_ts: observedEnd, duration_sec: bDur, observed_at: observedEnd, recorded_at: recordedAt };
    run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
      s.id, s.client_id, u.id, 'BREAK_END', bOrig.label, s.break_started_at, observedEnd, bDur, observedEnd, recordedAt, 'Auto-closed when session ended', JSON.stringify(bOrig), '[]', JSON.stringify({ auto_closed: true }));
  }
  const rawDurationSec = Math.max(1, Math.round((endDt.getTime() - new Date(s.start).getTime()) / 1000));
  const durationSec = Math.max(1, rawDurationSec - finalTotalPauseSec);
  const minutes = Math.max(1, Math.round(durationSec / 60));
  let billableMinutes = minutes;
  if (b && b.minutes_override !== undefined && b.minutes_override !== null && b.minutes_override !== '') {
    if (!['BCBA', 'OWNER', 'ADMIN', 'SUPER_ADMIN'].includes(u.role)) {
      bad(403, 'Only a BCBA or Administrator can override billable session minutes.');
    }
    const ov = Number(b.minutes_override);
    if (!Number.isFinite(ov) || ov < 1 || ov > 480) {
      bad(400, 'minutes_override must be between 1 and 480 minutes.');
    }
    billableMinutes = Math.round(ov);
  }
  const units = G.calcUnits(billableMinutes);
  const nextAttendance = (b && b.attendance_status) ? String(b.attendance_status) : (s.attendance_status || 'Completed');
  const nextBarriers = (b && b.barriers !== undefined) ? String(b.barriers) : (s.barriers || '');
  run('UPDATE sessions SET end=?, units=?, break_started_at=?, pause_started_at=?, total_pause_sec=?, total_break_sec=?, attendance_status=?, barriers=? WHERE id=?',
    observedEnd, units, '', '', finalTotalPauseSec, finalTotalBreakSec, nextAttendance, nextBarriers, s.id);
  const origEnd = { event_type: 'SESSION_END', label: `Session Ended (${units} billable units)`, start_ts: s.start, end_ts: observedEnd, duration_sec: durationSec, raw_duration_sec: rawDurationSec, total_pause_sec: finalTotalPauseSec, observed_at: observedEnd, recorded_at: recordedAt, units };
  const seRes = run('INSERT INTO session_events(session_id,client_id,user_id,event_type,label,start_ts,end_ts,duration_sec,observed_at,recorded_at,notes,original_value_json,edit_history_json,meta_json) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
    s.id, s.client_id, u.id, 'SESSION_END', origEnd.label, s.start, observedEnd, durationSec, observedEnd, recordedAt, (b && b.notes) || '', JSON.stringify(origEnd), '[]', JSON.stringify({ units, minutes: billableMinutes, total_pause_sec: finalTotalPauseSec }));
  logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session', entity_id: s.id, action: 'END_SESSION', details: `Ended session #${s.id} at ${observedEnd} (${durationSec}s active / ${finalTotalPauseSec}s paused / ${units} billable units)` });
  const endEvent = enrichSessionEvent(get('SELECT * FROM session_events WHERE id=?', Number(seRes.lastInsertRowid)));
  const endView = sessionView(u, s.id, b, ctx);
  return { ok: true, units, end: observedEnd, recorded_at: recordedAt, duration_sec: durationSec, raw_duration_sec: rawDurationSec, total_pause_sec: finalTotalPauseSec, session_end_event: endEvent, sessionKpis: endView.sessionKpis, session_view: endView };
});
function fieldOperationBody(action, input) {
  const body = input && typeof input === 'object' ? input : {};
  const positiveId = value => Number.isSafeInteger(value) && value > 0;
  if (action === 'pause' && ['start', 'end'].includes(body.action)) return { action: body.action };
  if (action === 'trials' && positiveId(body.goal_id) && Object.hasOwn(G.LEVELS, body.level)) {
    return { goal_id: body.goal_id, level: body.level };
  }
  if (action === 'behavior-events' && positiveId(body.behavior_id)) {
    return { behavior_id: body.behavior_id, measurement_type: 'frequency', count: 1 };
  }
  if (action === 'undo' && ['trials', 'abc_logs', 'behavior_events'].includes(body.target_table) && positiveId(body.target_id)) {
    return { target_table: body.target_table, target_id: body.target_id };
  }
  if (action === 'abc') {
    const text = ['antecedent', 'behavior', 'consequence'].map(key => typeof body[key] === 'string' ? body[key].trim() : '');
    if (text.every(value => value.length > 0 && value.length <= 1500) &&
        ['Escape', 'Attention', 'Tangible', 'Sensory'].includes(body.perceived_function)) {
      return { antecedent: text[0], behavior: text[1], consequence: text[2], perceived_function: body.perceived_function };
    }
  }
  if (action === 'end') return {};
  bad(400, 'Check the fields and try again.', 'INVALID_FIELD_ENTRY');
}

const fieldSessionOperations = new Set(['pause', 'trials', 'behavior-events', 'abc', 'undo', 'end']);
const serializedSessionOperations = new Set([...fieldSessionOperations, 'breaks', 'trials/last', 'behavior-events/last', 'meta']);

function clinicalTransaction(routePath, id, work) {
  if (DB_ENGINE !== 'postgres') return work();
  const entity = routePath === appointmentStartRoute ? 'appointment' : 'session';
  return db.transaction(() => {
    get('SELECT pg_advisory_xact_lock(hashtextextended(?, 0))', `eba:${entity}:${Number(id)}`);
    return work();
  });
}

function fieldSession(user, id) {
  const session = get('SELECT * FROM sessions WHERE id=?', Number(id));
  if (!session || Number(session.user_id) !== Number(user.id) || !canSeeClient(user, session.client_id)) {
    bad(404, 'Session not found.', 'SESSION_NOT_FOUND');
  }
  const client = get('SELECT id,name,status FROM clients WHERE id=?', session.client_id);
  if (!client || client.status === 'archived') bad(404, 'Session not found.', 'SESSION_NOT_FOUND');
  return { session, client };
}

function fieldSessionView(user, id) {
  const { session, client } = fieldSession(user, id);
  const timer = computeSessionKpis(session);
  return {
    id: session.id, client: { id: client.id, name: client.name },
    start: session.start, end: session.end || null, minutes: timer.billableMinutes,
    elapsed_seconds: timer.activeDurationSec, paused: timer.pauseActive,
    server_time: new Date().toISOString(),
    goals: all('SELECT id,title,status,configured_prompts FROM goals WHERE client_id=?', client.id)
      .filter(goal => ['active', 'revised'].includes(goal.status))
      .map(({ id: goalId, title, configured_prompts }) => ({ id: goalId, title, prompts: String(configured_prompts || 'I,V,G').split(',') })),
    behaviors: all('SELECT id,name,measurement_type,status FROM behavior_programs WHERE client_id=?', client.id)
      .filter(item => item.status === 'active' && item.measurement_type === 'frequency')
      .map(({ id: behaviorId, name }) => ({ id: behaviorId, name }))
  };
}

function fieldMutation(user, body, ctx, routePath, id, operation, authorize, apply) {
  if (!ctx.nativeSession) bad(401, 'A device session is required.', 'NATIVE_SIGN_IN_REQUIRED');
  assertClinicBaaExecuted(user);
  const requestKey = String(ctx.headers['idempotency-key'] || '');
  if (!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(requestKey)) bad(400, 'Supply a request identifier.', 'REQUEST_KEY_REQUIRED');
  const clinicId = getUserClinicId(user);
  const scope = `${operation}:${Number(id)}`;
  const hash = crypto.createHash('sha256').update(JSON.stringify(body)).digest('hex');
  return clinicalTransaction(routePath, id, () => {
    const subject = authorize();
    const prior = get('SELECT body_hash,result_json FROM field_mutations WHERE clinic_id=? AND actor_id=? AND operation=? AND request_key=?',
      clinicId, user.id, scope, requestKey);
    if (prior) {
      if (prior.body_hash !== hash) bad(409, 'This request identifier was already used.', 'REQUEST_KEY_CONFLICT');
      return JSON.parse(prior.result_json);
    }
    const result = apply(subject);
    logAudit(user, { clinic_id: clinicId, session_id: result.session_id, entity_type: 'session',
      action: 'FIELD_ENTRY_SAVED', request: `POST ${routePath}`, ip_address: ctx.ip, user_agent: ctx.userAgent, required: true });
    run('INSERT INTO field_mutations(clinic_id,actor_id,operation,request_key,body_hash,result_json) VALUES(?,?,?,?,?,?)',
      clinicId, user.id, scope, requestKey, hash, JSON.stringify(result));
    return result;
  });
}

route('GET', '/api/v1/sessions/active', (u) => {
  requireFieldClinician(u);
  const visible = new Set(visibleClients(u).filter(client => String(client.status || 'active') === 'active').map(client => client.id));
  const open = listOpenSessionsForUser(u).filter(item => item.owned_by_me && visible.has(item.client_id));
  return { items: open.map(item => ({ id: item.id, client_name: item.client_name, start: item.start })) };
});

route('GET', '/api/v1/sessions/:id', (u, _b, p) => {
  requireFieldClinician(u);
  return fieldSessionView(u, p.id);
});

route('POST', '/api/v1/appointments/:id/start', (u, _b, p, ctx) => {
  requireFieldClinician(u);
  return fieldMutation(u, {}, ctx, appointmentStartRoute, p.id, 'start', () => {
    const appointment = get('SELECT id,client_id,user_id,status FROM appointments WHERE id=?', Number(p.id));
    const client = appointment ? get('SELECT status FROM clients WHERE id=?', appointment.client_id) : null;
    if (!appointment || !client || String(client.status || 'active') !== 'active' ||
        Number(appointment.user_id) !== Number(u.id) || !canSeeClient(u, appointment.client_id) ||
        !['scheduled', 'in_progress', 'completed'].includes(String(appointment.status || 'scheduled').toLowerCase())) {
      bad(404, 'Appointment not found.', 'APPOINTMENT_NOT_FOUND');
    }
  }, () => {
    const existing = get('SELECT id,user_id FROM sessions WHERE appointment_id=?', Number(p.id));
    if (existing && Number(existing.user_id) !== Number(u.id)) bad(404, 'Session not found.', 'SESSION_NOT_FOUND');
    const appointment = get('SELECT status FROM appointments WHERE id=?', Number(p.id));
    if (!existing && String(appointment.status).toLowerCase() === 'completed') {
      bad(409, 'This appointment is already complete.', 'APPOINTMENT_COMPLETED');
    }
    const output = startAppointment(u, {}, p);
    return { session_id: output.id };
  });
});

function handleFieldOperation(operation, u, b, p, ctx) {
  requireFieldClinician(u);
  const path = '/api/sessions/:id/' + operation;
  const payload = fieldOperationBody(operation, b);
  return fieldMutation(u, payload, ctx, path, p.id, operation, () => fieldSession(u, p.id), ({ session }) => {
    if (session.end) bad(409, 'This session has ended.', 'SESSION_ENDED');
    if (operation === 'trials') {
      const goal = get('SELECT status,configured_prompts FROM goals WHERE id=? AND client_id=?', payload.goal_id, session.client_id);
      const prompts = String(goal?.configured_prompts || 'I,V,G').split(',');
      if (!goal || !['active', 'revised'].includes(goal.status) || !prompts.includes(payload.level)) {
        bad(404, 'This trial target or prompt is no longer available.', 'TARGET_NOT_AVAILABLE');
      }
    }
    if (operation === 'behavior-events') {
      const program = get('SELECT status,measurement_type FROM behavior_programs WHERE id=? AND client_id=?', payload.behavior_id, session.client_id);
      if (!program || program.status !== 'active' || program.measurement_type !== 'frequency') {
        bad(404, 'This behavior target is no longer available.', 'TARGET_NOT_AVAILABLE');
      }
    }
    if (operation === 'undo') {
      const author = get(`SELECT user_id FROM ${payload.target_table} WHERE id=? AND session_id=?`, payload.target_id, session.id);
      if (!author || Number(author.user_id) !== Number(u.id)) bad(404, 'Entry not found.', 'ENTRY_NOT_FOUND');
    }
    const action = routes.find(entry => entry.m === 'POST' && entry.path === path);
    const result = action.fn(u, payload, p, ctx);
    return { id: result.id ?? null, ok: result.ok !== false, session_id: session.id };
  });
}

for (const operation of fieldSessionOperations) {
  route('POST', '/api/v1/sessions/:id/' + operation, (u, b, p, ctx) => handleFieldOperation(operation, u, b, p, ctx));
}

route('POST', '/api/sessions/:id/note/generate', (u, b, p, ctx) => {
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const v = sessionView(u, p.id, b, ctx); const s = v.session;
  const minutes = s.end ? Math.max(1, Math.round((new Date(s.end) - new Date(s.start)) / 60000)) : Math.round((Date.now() - new Date(s.start)) / 60000);
  const note = G.generateNote({ client: v.client, session: { setting: v.appt && v.appt.setting, attendance_status: s.attendance_status, barriers: s.barriers }, minutes: b.minutes || minutes, units: s.units || G.calcUnits(minutes), goalSummaries: v.goals.map((g) => ({ title: g.title, ...g.summary })), plan: v.plans[0] && v.plans[0].data, story: v.stories[0] && v.stories[0].content, abcLogs: v.abcLogs, behaviorSummary: v.behaviorSummary });
  return { note };
});
route('PUT', '/api/sessions/:id/note', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id);
  if (s.note_status === 'signed') bad(400, 'Note already signed'); if (u.role === 'PARENT') bad(403, 'Not allowed');
  run('UPDATE sessions SET note=?, note_status=\'draft\' WHERE id=?', b.note || '', s.id); return {};
});
route('POST', '/api/sessions/:id/note/submit', (u, b, p, ctx) => {
  const s = ensureSessionRecord(u, p.id, b, ctx); clientOr403(u, s.client_id);
  if (u.role === 'PARENT') bad(403, 'Not allowed');
  const note = b.note !== undefined ? b.note : s.note;
  if (!note) bad(400, 'Note is empty');
  if (s.note_status === 'signed') bad(400, 'Note already signed by BCBA');
  const now = new Date().toISOString();
  run('UPDATE sessions SET note=?, note_status=\'pending_approval\', submitted_by=?, rbt_signed_at=? WHERE id=?', note, u.name, now, s.id);
  logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_note', entity_id: s.id, action: 'SUBMIT_NOTE', details: `RBT ${u.name} submitted session note for BCBA review` });
  return { status: 'pending_approval', submitted_by: u.name, rbt_signed_at: now };
});
route('POST', '/api/sessions/:id/note/sign', (u, b, p, ctx) => {
  need(u, 'BCBA'); const s = ensureSessionRecord(u, p.id, b, ctx);
  clientOr403(u, s.client_id);
  if (s.note_status === 'signed') bad(409, 'Session note is already co-signed and locked');
  const note = b.note !== undefined ? b.note : s.note;
  if (!note) bad(400, 'Note is empty');
  if (!s.end) bad(400, 'Session must be ended before signing note');
  const now = new Date().toISOString();
  run('UPDATE sessions SET note=?, note_status=\'signed\', signed_by=?, bcba_signed_at=? WHERE id=?', note, u.name, now, s.id);
  // Deduct units from authorization: 97155 for BCBA appointment, 97153 for RBT appointment
  const appt = get('SELECT * FROM appointments WHERE id=?', s.appointment_id);
  const code = (appt && appt.role === 'BCBA') ? '97155' : '97153';
  run('UPDATE authorizations SET used = used + ? WHERE client_id=? AND code=?', (s.units || 0), s.client_id, code);
  logAudit(u, { client_id: s.client_id, session_id: s.id, entity_type: 'session_note', entity_id: s.id, action: 'COSIGN_NOTE', details: `BCBA ${u.name} co-signed and locked session note (${s.units || 0} units CPT ${code})` });
  return { status: 'signed', signed_by: u.name, bcba_signed_at: now };
});
route('GET', '/api/notes', (u) => {
  const rows = all('SELECT s.*, c.name client FROM sessions s JOIN clients c ON c.id=s.client_id WHERE s.end IS NOT NULL ORDER BY s.id DESC').filter((s) => u.role !== 'PARENT' && canSeeClient(u, s.client_id));
  return rows.map((s) => {
    const goals = all('SELECT * FROM goals WHERE client_id=? AND status IN (\'active\',\'revised\')', s.client_id);
    const behEvs = all('SELECT * FROM behavior_events WHERE session_id=?', s.id);
    const trials = all('SELECT * FROM trials WHERE session_id=?', s.id);
    const abcs = all('SELECT * FROM abc_logs WHERE session_id=?', s.id);
    return { ...s, sessionKpis: computeSessionKpis(s, goals, behEvs, trials, abcs) };
  });
});

// ---------- Multi-Payer ABA Revenue Cycle Management (RCM 1.0 - Milestone 1 /api/v1/*) ----------
// Keeps clinical permissions (RBT/BCBA) strictly separated from financial billing permissions (OWNER/ADMIN/BILLER).
const rcm = createRcmService({
  all,
  get,
  run,
  bad,
  getUserClinicId,
  logAudit,
  encSecret: MFA_ENC_KEY,
  eventSigningSecret: SECRET,
  isDemoMode: () => DEMO_MODE,
  isProductionMode: () => PRODUCTION_MODE
});

const needRcmRead = (u) => need(u, 'OWNER', 'ADMIN', 'BILLER', 'BCBA');
const needRcmFinance = (u) => need(u, 'OWNER', 'ADMIN', 'BILLER');

route('GET', '/api/v1/rcm/overview', (u) => {
  needRcmRead(u);
  return rcm.getWorkbenchOverview(u);
});

// Payers, Plans, Contracts, Fee Schedules & Versioned Rules
route('GET', '/api/v1/payers', (u) => {
  needRcmRead(u);
  return rcm.listPayers(u);
});
route('POST', '/api/v1/payers', (u, b) => {
  needRcmFinance(u);
  return rcm.createPayer(u, b);
});
route('GET', '/api/v1/payer-plans', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listPlans(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/payer-plans', (u, b) => {
  needRcmFinance(u);
  return rcm.createPlan(u, b);
});
route('GET', '/api/v1/payer-contracts', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listContracts(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/payer-contracts', (u, b) => {
  needRcmFinance(u);
  return rcm.createContract(u, b);
});
route('GET', '/api/v1/fee-schedules', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listFeeSchedules(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/fee-schedules', (u, b) => {
  needRcmFinance(u);
  return rcm.createFeeSchedule(u, b);
});
route('GET', '/api/v1/payer-rules', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listPayerRules(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/payer-rules', (u, b) => {
  needRcmFinance(u);
  return rcm.createPayerRule(u, b);
});
route('POST', '/api/v1/payer-rules/:id/approve', (u, b, p) => {
  needRcmFinance(u);
  return rcm.approvePayerRule(u, p.id, b);
});

// Patient Insurance History & 270/271 Eligibility
route('GET', '/api/v1/patient-insurance', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listPatientInsurance(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/patient-insurance', (u, b) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.createPatientInsurance(u, b);
});
route('POST', '/api/v1/eligibility/check', (u, b) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.runEligibility(u, b);
});

// Authorizations & Transactional Unit Ledger
route('GET', '/api/v1/authorizations', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listAuthorizations(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/authorizations', (u, b) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.createAuthorization(u, b);
});
route('GET', '/api/v1/authorizations/:id/balance', (u, _b, p) => {
  needRcmRead(u);
  return rcm.getAuthorizationBalance(u, p.id);
});
route('POST', '/api/v1/authorizations/:id/ledger', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  const clinicId = getUserClinicId(u);
  const auth = rcm.getAuthorizationBalance(u, p.id);
  return rcm.recordAuthLedgerEvent(u, clinicId, {
    authorization_id: auth.id,
    authorization_line_id: b && b.authorization_line_id,
    event_type: b && b.event_type,
    units: b && b.units,
    reason: b && b.reason
  });
});

// Session-to-Claim, Billing Validation & Structured Holds Queue
route('POST', '/api/v1/sessions/:id/bill', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.billSession(u, p.id, b);
});
route('POST', '/api/v1/billing/validate', (u, b) => {
  needRcmRead(u);
  return rcm.validateBillingPayload(u, b);
});
route('GET', '/api/v1/billing/holds', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listBillingHolds(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/billing/holds/:id/resolve', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.resolveBillingHold(u, p.id, b);
});

// Claims Lifecycle, X12 837P, Idempotent Submission, 999/277CA Acks, Void & Correct
route('GET', '/api/v1/claims', (u, _b, _p, ctx) => {
  needRcmFinance(u);
  return rcm.listClaims(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/claims', (u, b) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.createClaim(u, b);
});
route('GET', '/api/v1/claims/:id/status', (u, _b, p) => {
  needRcmFinance(u);
  return rcm.findClaimById(u, p.id);
});
route('GET', '/api/v1/claims/:id/edi', (u, _b, p) => {
  needRcmFinance(u);
  const clm = rcm.findClaimById(u, p.id);
  return { claim_id: clm.uuid, control_number: clm.control_number, frequency_code: clm.frequency_code, edi_837p: clm.edi_payload };
});
route('POST', '/api/v1/claims/:id/submit', (u, b, p, ctx) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.submitClaim(u, p.id, b, (ctx && ctx.headers) || {});
});
route('POST', '/api/v1/claims/:id/ack', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.processSandboxAcknowledgments(u, p.id, b);
});
route('POST', '/api/v1/claims/:id/void', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.voidClaim(u, p.id, b);
});
route('POST', '/api/v1/claims/:id/correct', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.correctClaim(u, p.id, b);
});

// X12 835 ERA Import, Immutable Payment Posting & Reversals
route('POST', '/api/v1/era/import', (u, b) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.importEra835(u, b);
});
route('POST', '/api/v1/payments/post', (u, b, _p, ctx) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.postManualPayment(u, b, (ctx && ctx.headers) || {});
});
route('POST', '/api/v1/payments/:id/reverse', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.reversePayment(u, p.id, b);
});

// Denials Work Queue & Financial / Payer Performance Analytics
route('GET', '/api/v1/denials', (u, _b, _p, ctx) => {
  needRcmFinance(u);
  return rcm.listDenials(u, (ctx && ctx.query) || {});
});
route('PATCH', '/api/v1/denials/:id', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.updateDenial(u, p.id, b);
});
route('GET', '/api/v1/reports/financial', (u) => {
  needRcmFinance(u);
  return rcm.getFinancialReport(u);
});
route('GET', '/api/v1/reports/payer-performance', (u) => {
  needRcmFinance(u);
  return rcm.getPayerPerformance(u);
});

// Integrated ABA Billing Module MVP: Auto-Sync Billing Entries, Owner/Admin Override, Client Billing Profiles, Private-Pay Invoices & CSV Reports
route('GET', '/api/v1/billing-entries', (u, _b, _p, ctx) => {
  needRcmRead(u);
  return rcm.listBillingEntries(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/billing-entries/sync', (u) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.syncCompletedSessionsToBillingEntries(u, getUserClinicId(u));
});
route('PUT', '/api/v1/billing-entries/:id/revalidate', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.revalidateBillingEntry(u, p.id, b);
});
route('POST', '/api/v1/billing-entries/:id/override-auth', (u, b, p) => {
  need(u, 'OWNER', 'ADMIN');
  assertClinicBaaExecuted(u);
  return rcm.overrideAuthorizationHold(u, p.id, b);
});
route('GET', '/api/v1/client-billing', (u) => {
  needRcmRead(u);
  return rcm.listClientBillingProfiles(u);
});
route('PUT', '/api/v1/client-billing/:clientId', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.upsertClientBillingProfile(u, p.clientId, b);
});
route('GET', '/api/v1/invoices', (u, _b, _p, ctx) => {
  needRcmFinance(u);
  return rcm.listInvoices(u, (ctx && ctx.query) || {});
});
route('POST', '/api/v1/invoices', (u, b) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.createInvoice(u, b);
});
route('POST', '/api/v1/invoices/:id/send', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.sendInvoice(u, p.id, b);
});
route('POST', '/api/v1/invoices/:id/payments', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.recordInvoicePayment(u, p.id, b);
});
route('POST', '/api/v1/invoices/:id/void', (u, b, p) => {
  needRcmFinance(u);
  assertClinicBaaExecuted(u);
  return rcm.voidInvoice(u, p.id, b);
});
route('GET', '/api/v1/reports/export-csv', (u, _b, _p, ctx) => {
  needRcmFinance(u);
  const type = String((ctx && ctx.query && ctx.query.type) || 'claims');
  return rcm.exportReportCsv(u, type);
});

// ---------- parent story page (HIPAA hardened: expiring link + optional PIN + noindex + no-referrer) ----------
function storyPage(token, providedPin = '') {
  const s = get('SELECT * FROM stories WHERE token=? AND status=\'shared\'', token);
  if (!s) return { status: 404, html: 'Story not found' };
  if (s.expires_at && new Date(s.expires_at).getTime() < Date.now()) {
    return { status: 410, html: '<!doctype html><meta charset=utf-8><meta name=robots content="noindex,nofollow"><title>Link Expired</title><body style="font-family:system-ui;background:#f6f5f1;color:#191815;max-width:460px;margin:48px auto;text-align:center;padding:24px"><div style="background:#fff;border:1px solid #e5e1d8;border-radius:12px;padding:28px"><h2 style="margin-top:0">Shared Story Link Expired</h2><p style="color:#57534e">For child privacy (HIPAA), shared story links expire automatically. Ask your BCBA for a fresh link.</p></div></body>' };
  }
  const esc = (t) => String(t).replace(/[&<>"]/g, (m) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[m]));
  const safeJson = (v) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  if (s.access_pin && !MFA.timingSafeEqualStr(String(providedPin || '').trim(), String(s.access_pin).trim())) {
    const errBanner = providedPin ? '<p style="color:#b51f4a;font-weight:600;font-size:0.88rem">Incorrect PIN. Please check with your BCBA and try again.</p>' : '';
    return {
      status: 200,
      html: `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content="noindex,nofollow"><title>Protected Caregiver Story</title>
<style>body{font-family:-apple-system,BlinkMacSystemFont,'DM Sans',sans-serif;background:#f6f5f1;color:#191815;margin:0;padding:24px;min-height:100vh;display:flex;align-items:center;justify-content:center}.box{background:#fff;border:1px solid #e5e1d8;border-radius:12px;padding:30px 26px;max-width:420px;width:100%;box-shadow:0 4px 20px rgba(25,24,21,0.06);text-align:center}input{font-size:1.3rem;padding:10px 14px;border:1px solid #d4cfc3;border-radius:8px;width:180px;text-align:center;letter-spacing:4px;font-family:ui-monospace,monospace}input:focus{outline:2px solid #0f5c5c;outline-offset:1px}button{margin-top:14px;padding:10px 22px;border:1px solid #0f5c5c;border-radius:8px;background:#0f5c5c;color:#fff;font-size:0.95rem;font-weight:600;cursor:pointer}button:hover{background:#0b4646}</style>
<div class=box><div style="font-family:ui-monospace,monospace;font-size:0.72rem;color:#0f5c5c;text-transform:uppercase;letter-spacing:0.06em;margin-bottom:6px">Protected Caregiver Link</div><h2 style="margin:0 0 8px;font-size:1.35rem">Caregiver Story Access</h2><p style="color:#57534e;font-size:0.9rem;margin:0 0 16px">Enter the privacy PIN provided by your BCBA to view this illustrated social story.</p>${errBanner}<form method=POST><input name=pin type=password inputmode=numeric autocomplete=one-time-code placeholder="PIN" required><br><button type=submit>Unlock Story</button></form></div>`
    };
  }
  const hydrated = hydrateStoryRecord(s);
  const c = hydrated.content || parse(s.content) || { title: 'Social Story', sentences: [] };
  const sentences = Array.isArray(c.sentences) ? c.sentences : [];
  const defaultTypes = ['Descriptive', 'Perspective', 'Affirmative', 'Coaching', 'Affirmative'];
  const initStyle = ['illustrated', 'pecs', 'calm_pastel'].includes(c.visual_style) ? c.visual_style : 'illustrated';
  const audit = hydrated.audit || c.audit || { ratio: 3.0, passesGray102: true };
  const readStats = hydrated.readStats || { homeReads: 0, totalReads: 0 };
  const comp = (c.comprehension && Array.isArray(c.comprehension.options) && c.comprehension.options.length)
    ? c.comprehension
    : {
        prompt: 'After reading together, what is a calm, helpful choice to try?',
        options: [
          { id: 'a', label: 'Use calm words, a break card, or three slow breaths', helpful: true, feedback: 'Wonderful choice! Asking for what helps keeps everyone calm and supported.' },
          { id: 'b', label: 'Ask a parent or teacher for help or extra time', helpful: true, feedback: 'Great thinking! Trusted adults are always happy to help.' },
          { id: 'c', label: 'Keep big feelings bottled up without asking for help', helpful: false, feedback: 'Big feelings are okay, and using our calm words or break card helps us feel safe.' }
        ]
      };
  const clientPayload = {
    title: c.title || 'Social Story',
    visual_style: initStyle,
    story_intent: c.story_intent || 'support',
    sentences: sentences.map((x) => ({
      scene: x.scene || '',
      type: x.type || 'descriptive',
      wh_tag: x.wh_tag || '',
      text: x.text || '',
      icon: x.icon || '',
      custom_image: (typeof x.custom_image === 'string' && x.custom_image.startsWith('data:image/')) ? x.custom_image : ''
    })),
    comprehension: comp
  };
  return {
    status: 200,
    html: `<!doctype html><html lang=en><head><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><meta name=robots content="noindex,nofollow"><title>${esc(c.title)} · Caregiver Social Story</title>
<link rel=preconnect href="https://fonts.googleapis.com"><link rel=preconnect href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700&family=Fraunces:opsz,wght@9..144,500;9..144,600&family=IBM+Plex+Mono:wght@500;600&display=swap" rel=stylesheet>
<style>
:root{--ease-out:cubic-bezier(0.23,1,0.32,1);--pri:#0f5c5c;--ink:#191815;--muted:#57534e;--border:#ded8ca;--paper:#f4f1ea;--leaf:#faf8f3}
*{box-sizing:border-box}
body{font-family:'DM Sans',-apple-system,BlinkMacSystemFont,sans-serif;background:var(--paper);color:var(--ink);margin:0;padding:24px 16px 56px;overflow-x:hidden;-webkit-font-smoothing:antialiased}
.shell{max-width:900px;margin:0 auto}
.hd{display:flex;justify-content:space-between;align-items:flex-end;gap:14px;flex-wrap:wrap;padding-bottom:16px;border-bottom:1px solid var(--border);margin-bottom:14px}
.meta-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:6px;font-family:'IBM Plex Mono',monospace;font-size:0.72rem;color:var(--muted)}
.pill{display:inline-flex;align-items:center;gap:5px;font-family:'IBM Plex Mono',monospace;font-size:0.7rem;font-weight:600;padding:3px 9px;border-radius:999px;background:#e6f3ee;color:#0f5c5c;border:1px solid #bfd9d2}
h1{margin:0;font-family:'Fraunces',Georgia,serif;font-size:1.8rem;font-weight:600;color:var(--ink);line-height:1.18;letter-spacing:-0.02em}
.bar{display:flex;gap:7px;flex-wrap:wrap;align-items:center}
.subbar{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;margin-bottom:14px}
.eba-ico{display:inline-block;vertical-align:-0.14em;flex-shrink:0}
button{display:inline-flex;align-items:center;justify-content:center;gap:6px;font-family:inherit;font-size:0.82rem;font-weight:600;padding:7px 13px;border-radius:8px;border:1px solid #d5cfc0;background:#fff;color:#292524;cursor:pointer;transition:background-color 140ms ease,border-color 140ms ease,transform 120ms var(--ease-out)}
button:hover:not(:disabled){border-color:#0f5c5c;background:#f8fbfa}
button:active:not(:disabled){transform:scale(0.97)}
button.pri,button.on{background:var(--pri);border-color:var(--pri);color:#fff}
button.pri:hover:not(:disabled),button.on:hover:not(:disabled){background:#0b4646;border-color:#0b4646}
button.sm{padding:5px 10px;font-size:0.74rem}
button:disabled{opacity:0.42;cursor:not-allowed}
select.v-sel{font-family:inherit;font-size:0.74rem;font-weight:500;padding:5px 8px;border-radius:8px;border:1px solid #d5cfc0;background:#fff;color:var(--ink);max-width:175px}
.breath{display:none;align-items:center;justify-content:space-between;gap:16px;flex-wrap:wrap;padding:14px 18px;margin-bottom:14px;border-radius:12px;background:#eaf3f0;border:1px solid #c0d9d3}
.breath.open{display:flex;animation:fadeUp 200ms var(--ease-out) both}
.b-orb{position:relative;width:54px;height:54px;display:flex;align-items:center;justify-content:center;flex-shrink:0}
.b-ring{position:absolute;inset:0;border-radius:50%;background:rgba(15,92,92,0.16);border:1.5px solid rgba(15,92,92,0.36);animation:breathCycle 12s ease-in-out infinite}
.b-core{width:22px;height:22px;border-radius:50%;background:var(--pri);color:#fff;display:flex;align-items:center;justify-content:center;z-index:1}
@keyframes breathCycle{0%,100%{transform:scale(0.62);opacity:0.55}33%{transform:scale(1);opacity:0.95}66%{transform:scale(0.9);opacity:0.85}}
.card{background:var(--leaf);border:1px solid var(--border);border-radius:16px;padding:26px 28px 22px;box-shadow:0 18px 46px -18px rgba(25,24,21,0.16),0 2px 8px rgba(25,24,21,0.04)}
.page{display:none;grid-template-columns:minmax(260px,48%) minmax(0,1fr);gap:32px;align-items:center;position:relative}
.page:not(.quiz-page){background-image:linear-gradient(90deg,transparent calc(49.5% - 16px),rgba(25,24,21,0.045) 49.5%,rgba(255,255,255,0.75) calc(49.5% + 1px),transparent calc(49.5% + 20px))}
.page.active{display:grid;animation:turnIn 240ms var(--ease-out) both}
.page.quiz-page{grid-template-columns:1fr}
.all-mode .page{display:grid;margin-bottom:24px;padding-bottom:24px;border-bottom:1px solid #e6e0d2;animation:none}
.all-mode .page:last-of-type{border-bottom:none;margin-bottom:0;padding-bottom:0}
.story-depth-stage,.story-art-plate{position:relative;width:100%;aspect-ratio:4/3;border-radius:11px;overflow:hidden;border:1px solid #dcd5c5;background:#f0ece1;box-shadow:0 8px 24px -14px rgba(25,24,21,0.28)}
.story-depth-layer{position:absolute;inset:0;display:flex;align-items:center;justify-content:center}
.story-art-img-layer{inset:-2%;width:104%;height:104%}
.story-art-img{width:100%;height:100%;object-fit:cover;display:block;transition:transform 320ms var(--ease-out),filter 240ms ease}
.story-art-plate:hover .story-art-img{transform:scale(1.022)}
.story-style-calm .story-art-img{filter:saturate(0.64) contrast(0.92) brightness(1.04)}
.story-calm-veil{position:absolute;inset:0;background:rgba(226,237,232,0.16);pointer-events:none;z-index:2}
.story-depth-layer svg{width:100%;height:100%;display:block}
.story-style-pecs{background:#fff!important;border:2px solid #191815!important;box-shadow:none!important}
.story-folio-pill{position:absolute;top:9px;left:9px;z-index:4;font-family:'IBM Plex Mono',monospace;font-size:0.68rem;font-weight:600;padding:2px 8px;border-radius:999px;background:rgba(250,248,243,0.92);color:var(--pri);border:1px solid rgba(15,92,92,0.2)}
.story-folio-pill.is-pecs{background:#191815;color:#fff;border-color:#191815}
.story-photo-badge{position:absolute;bottom:9px;left:9px;z-index:4;display:inline-flex;align-items:center;gap:5px;font-family:'IBM Plex Mono',monospace;font-size:0.65rem;font-weight:600;padding:2px 8px;border-radius:999px;background:rgba(25,24,21,0.8);color:#fff}
.leaf-right{display:flex;flex-direction:column;justify-content:space-between;min-height:230px;min-width:0}
.story-type-badge{display:inline-flex;align-items:center;gap:5px;padding:3px 10px;border-radius:999px;font-size:0.74rem;font-weight:600;border:1px solid transparent;margin-bottom:12px}
.story-type-badge.is-descriptive{background:#eef5f4;color:#0f5c5c;border-color:#cbe0dc}
.story-type-badge.is-perspective{background:#edf3f8;color:#234969;border-color:#cbdce9}
.story-type-badge.is-affirmative{background:#ebf6ee;color:#165934;border-color:#bfe0c9}
.story-type-badge.is-coaching{background:#fcf4e6;color:#7c470a;border-color:#edd4aa}
.txt{font-family:'Fraunces',Georgia,serif;font-size:1.42rem;line-height:1.52;color:var(--ink);margin:0 0 18px;letter-spacing:-0.01em}
.large-text .txt{font-size:1.8rem;line-height:1.42}
.kw{display:inline;border-radius:4px;padding:0 1px;transition:background-color 110ms ease,color 110ms ease}
.kw.is-spoken{background:#d5ede7;color:#0b4646}
.prog{height:3px;width:100%;background:#eae4d6;border-radius:999px;overflow:hidden;margin-bottom:10px}
.prog-fill{height:100%;width:0%;background:var(--pri);border-radius:999px;transition:width 150ms linear}
.leaf-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:0.76rem;color:var(--muted);padding-top:10px;border-top:1px solid #eae4d6}
.leaf-foot>span:last-child{white-space:nowrap;flex-shrink:0}
.q-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(210px,1fr));gap:12px;margin:16px 0}
.q-opt{text-align:left;padding:14px 15px;border-radius:11px;background:#fff;border:1.5px solid var(--border);display:flex;flex-direction:column;align-items:flex-start;gap:8px}
.q-opt-hd{display:flex;align-items:center;justify-content:space-between;width:100%}
.q-ico{width:28px;height:28px;border-radius:8px;background:#eef5f4;color:var(--pri);border:1px solid #cfe2de;display:inline-flex;align-items:center;justify-content:center}
.q-opt.is-helpful{border-color:#15803d;background:#eefaf2}
.q-opt.is-helpful .q-ico{background:#15803d;color:#fff;border-color:#15803d}
.q-opt.is-coach{border-color:#d97706;background:#fffbeb}
.q-opt.is-coach .q-ico{background:#d97706;color:#fff;border-color:#d97706}
.q-fb{padding:12px 14px;border-radius:10px;font-size:0.9rem;margin-bottom:14px;display:none}
.q-fb.show{display:block}
.q-fb.is-helpful{background:#ecfdf5;border:1px solid #a7f3d0;color:#065f46}
.q-fb.is-coach{background:#fffbeb;border:1px solid #fde68a;color:#92400e}
.home-log{margin-top:14px;padding-top:16px;border-top:1px solid #e6e0d2}
.home-log-row{display:flex;gap:8px;flex-wrap:wrap;align-items:center;margin-top:10px}
.home-log input{flex:1;min-width:190px;padding:8px 11px;border:1px solid #d5cfc0;border-radius:8px;font-family:inherit;font-size:0.86rem;background:#fff}
.home-status{font-size:0.84rem;font-weight:600;color:#14532d;margin-top:8px}
.foot{display:flex;justify-content:space-between;align-items:center;gap:10px;margin-top:20px;padding-top:16px;border-top:1px solid #e6e0d2;flex-wrap:wrap}
.all-mode .foot{display:none}
.dots{display:flex;gap:6px;flex-wrap:wrap;justify-content:center}
.dot{width:8px;height:8px;padding:0;border:none;border-radius:999px;background:#d4cfc3;transition:width 200ms var(--ease-out),background-color 160ms ease}
.dot.on{width:24px;background:var(--pri)}
@keyframes turnIn{from{opacity:0;transform:translateX(14px) scale(0.99)}to{opacity:1;transform:translateX(0) scale(1)}}
@keyframes fadeUp{from{opacity:0;transform:translateY(-6px)}to{opacity:1;transform:translateY(0)}}
@media (max-width:720px){.page,.all-mode .page{grid-template-columns:1fr;gap:18px;background-image:none!important}.leaf-right{min-height:0}.card{padding:18px 16px}h1{font-size:1.42rem}.txt{font-size:1.22rem}}
@media (prefers-reduced-motion:reduce){.page.active,.breath.open,.b-ring{animation:none!important}.story-art-img{transition:none!important}}
@media print{.bar,.subbar,.foot,.home-log,.breath{display:none!important}.page{display:grid!important;margin-bottom:16px;break-inside:avoid}}
</style>
<script src="/story-art.js?v=20261214_3"></script>
</head><body>
<div class=shell id=book>
  <div class=hd>
    <div>
      <h1>${esc(c.title)}</h1>
      <div class=meta-row>
        <span>BCBA Approved Social Story</span>
        <span class=pill id=grayPill>Carol Gray 10.2 · ${audit.ratio}:1</span>
      </div>
    </div>
    <div class=bar>
      <button type=button class=pri id=speakBtn onclick="speakCurrent()">Read aloud</button>
      <button type=button id=breathBtn onclick="toggleBreath()">Calm Breath</button>
      <button type=button id=printBtn onclick="printBook()">Print booklet</button>
      <button type=button id=modeBtn onclick="toggleMode()">Show all pages</button>
    </div>
  </div>
  <div class=subbar>
    <div class=bar>
      <button type=button class="sm${initStyle === 'illustrated' ? ' on' : ''}" data-style="illustrated" onclick="setStyle('illustrated')">Picture Book</button>
      <button type=button class="sm${initStyle === 'pecs' ? ' on' : ''}" data-style="pecs" onclick="setStyle('pecs')">PECS</button>
      <button type=button class="sm${initStyle === 'calm_pastel' ? ' on' : ''}" data-style="calm_pastel" onclick="setStyle('calm_pastel')">Sensory-Calm</button>
    </div>
    <div class=bar>
      <select id=voiceSel class=v-sel aria-label="Narration voice"><option value="">Auto Calm Voice</option></select>
      <button type=button class=sm id=lgBtn onclick="toggleLarge()">A+ Large Text</button>
      <button type=button class=sm id=paceBtn onclick="togglePace()">Pace 0.92×</button>
    </div>
  </div>
  <div id=breathDrawer class=breath role=region aria-label="Calm Breathing Pacer">
    <div style="display:flex;align-items:center;gap:14px">
      <div class=b-orb><div class=b-ring></div><div class=b-core id=breathCore></div></div>
      <div>
        <div style="font-weight:700;font-size:0.88rem;color:var(--pri)">Co-Regulation Calm Breath (4–4–4)</div>
        <div id=breathCue style="font-family:'Fraunces',Georgia,serif;font-size:1.05rem;margin-top:2px">Breathe in slowly through your nose…</div>
      </div>
    </div>
    <button type=button class=sm onclick="toggleBreath()">Hide pacer</button>
  </div>
  <div class=card>
    ${sentences.map((x, i) => {
      const rawT = String(x.type || defaultTypes[i % defaultTypes.length]);
      const tLbl = rawT === 'directive' ? 'Coaching' : rawT.replace(/^\w/, (ch) => ch.toUpperCase());
      const wordsHtml = String(x.text || '').split(/\s+/).filter(Boolean).map((w, wi) => `<span class=kw data-w="${wi}">${esc(w)}</span>`).join(' ');
      return `
      <div class="page${i === 0 ? ' active' : ''}" data-idx="${i}" data-icon-meta="${esc(x.icon || '')}">
        <div class="scene-slot" data-scene-idx="${i}"><div class="story-art-plate"></div></div>
        <div class=leaf-right>
          <div>
            <div class="type-slot" data-type-idx="${i}"><span class="story-type-badge is-descriptive">${esc(tLbl)}</span></div>
            <p class=txt>${wordsHtml}</p>
          </div>
          <div>
            <div class=prog><div class=prog-fill data-prog-idx="${i}"></div></div>
            <div class=leaf-foot>
              <span>Tap <b>Read aloud</b> to follow along word by word</span>
              <span style="font-family:'IBM Plex Mono',monospace;font-variant-numeric:tabular-nums">Page ${String(i + 1).padStart(2, '0')} / ${String(sentences.length).padStart(2, '0')}</span>
            </div>
          </div>
        </div>
      </div>`;
    }).join('')}
    <div class="page quiz-page${sentences.length === 0 ? ' active' : ''}" data-idx="${sentences.length}">
      <div>
        <div id=quizBadgeSlot></div>
        <h2 style="margin:4px 0 6px;font-family:'Fraunces',Georgia,serif;font-size:1.38rem;font-weight:600">${esc(comp.prompt)}</h2>
        <div style="font-size:0.86rem;color:var(--muted)">Tap a choice together with your child, then log this home read so your BCBA can track progress across clinic and home.</div>
        <div class=q-grid>
          ${(comp.options || []).map((opt, oi) => `
            <button type=button class=q-opt data-oid="${esc(opt.id)}" data-oi="${oi}" onclick="pickQuiz('${esc(opt.id)}')">
              <div class=q-opt-hd>
                <span style="font-family:'IBM Plex Mono',monospace;font-size:0.68rem;font-weight:700;color:var(--pri)">CHOICE ${String.fromCharCode(65 + oi)}</span>
                <span class=q-ico data-qico="${oi}"></span>
              </div>
              <span style="font-size:0.94rem;font-weight:600;line-height:1.38;color:var(--ink)">${esc(opt.label)}</span>
            </button>`).join('')}
        </div>
        <div id=qFb class=q-fb></div>
        <div class=home-log>
          <div style="font-size:0.84rem;font-weight:600;color:var(--ink);margin-bottom:8px">Share Home Practice with Your BCBA <span style="font-family:'IBM Plex Mono',monospace;font-size:0.74rem;color:var(--muted);font-weight:500">(${readStats.homeReads} home read${readStats.homeReads === 1 ? '' : 's'} logged)</span></div>
          <div class=bar>
            <span style="font-size:0.78rem;color:var(--muted)">How did your child respond?</span>
            ${['Engaged', 'Calm', 'Neutral', 'Needed Break'].map((rec, ri) => `<button type=button class="sm rec-btn${ri === 0 ? ' on' : ''}" data-rec="${esc(rec)}" onclick="setRec('${esc(rec)}')">${esc(rec)}</button>`).join('')}
          </div>
          <div class=home-log-row>
            <input id=homeNote placeholder="Optional note for BCBA (e.g. Read before bedtime, loved the LEGO page)">
            <button type=button class=pri id=logHomeBtn onclick="logHomeRead()">Log Home Read for BCBA</button>
          </div>
          <div id=homeStatus class=home-status></div>
        </div>
      </div>
    </div>
    <div class=foot>
      <button type=button id=prevBtn onclick="step(-1)" disabled>Back</button>
      <div class=dots>
        ${sentences.map((_, i) => `<button type=button class="dot${i === 0 ? ' on' : ''}" aria-label="Page ${i + 1}" onclick="goPage(${i})"></button>`).join('')}
        <button type=button class="dot${sentences.length === 0 ? ' on' : ''}" aria-label="Try It Check-In" onclick="goPage(${sentences.length})"></button>
      </div>
      <button type=button class=pri id=nextBtn onclick="step(1)"${sentences.length === 0 ? ' disabled' : ''}>Next page</button>
    </div>
  </div>
</div>
<script>
const STORY=${safeJson(clientPayload)};
const STORY_TOKEN=${safeJson(String(token))};
const STORY_PIN=${safeJson(s.access_pin ? String(providedPin || '').trim() : '')};
let idx=0,curStyle=STORY.visual_style||'illustrated',pace=0.92,rec='Engaged',compPct=null,kTimer=null,bTimer=null;
const pages=[...document.querySelectorAll('.page')],dots=[...document.querySelectorAll('.dot')];
function ico(name,sz){return window.EbaStoryArt&&window.EbaStoryArt.renderIcon?window.EbaStoryArt.renderIcon(name,sz||14):'';}
function hydrateChromeIcons(){
  document.getElementById('grayPill').innerHTML=ico('shield',12)+'<span>Carol Gray 10.2 · ${audit.ratio}:1</span>';
  document.getElementById('speakBtn').innerHTML=ico('volume',14)+'<span>Read aloud</span>';
  document.getElementById('breathBtn').innerHTML=ico('wind',14)+'<span>Calm Breath</span>';
  document.getElementById('printBtn').innerHTML=ico('printer',14)+'<span>Print booklet</span>';
  document.getElementById('modeBtn').innerHTML=ico('grid',14)+'<span>Show all pages</span>';
  document.getElementById('prevBtn').innerHTML=ico('arrow_left',14)+'<span>Back</span>';
  document.getElementById('nextBtn').innerHTML='<span>'+(pages.length===2?'Try It! Check-In':'Next page')+'</span>'+ico('arrow_right',14);
  document.getElementById('logHomeBtn').innerHTML=ico('home',14)+'<span>Log Home Read for BCBA</span>';
  document.getElementById('breathCore').innerHTML=ico('wind',12);
  const qb=document.getElementById('quizBadgeSlot');
  if(qb&&window.EbaStoryArt)qb.innerHTML=window.EbaStoryArt.renderTypeBadge('affirmative','check','Try It! Check-In');
  const qIcos=['leaf','headphones','cloud','compass'];
  document.querySelectorAll('[data-qico]').forEach(el=>{el.innerHTML=ico(qIcos[Number(el.getAttribute('data-qico'))]|| 'leaf',14);});
  document.querySelectorAll('.type-slot').forEach(slot=>{
    const i=Number(slot.getAttribute('data-type-idx'));
    const pg=STORY.sentences[i];
    if(pg&&window.EbaStoryArt)slot.innerHTML=window.EbaStoryArt.renderTypeBadge(pg.type,pg.icon,pg.wh_tag);
  });
}
function populateVoices(){
  const sel=document.getElementById('voiceSel');
  if(!sel||!window.speechSynthesis||!window.speechSynthesis.getVoices)return;
  const vs=window.speechSynthesis.getVoices().filter(v=>/^en/i.test(v.lang||'')).slice(0,12);
  if(!vs.length)return;
  const cur=sel.value;
  sel.innerHTML='<option value="">Auto Calm Voice</option>'+vs.map(v=>'<option value="'+v.name.replace(/"/g,'&quot;')+'">'+v.name.replace(/Microsoft |Google /g,'').slice(0,26)+'</option>').join('');
  if(cur)sel.value=cur;
}
function renderScenes(){
  if(!window.EbaStoryArt)return;
  document.querySelectorAll('.scene-slot').forEach(slot=>{
    const i=Number(slot.getAttribute('data-scene-idx'));
    const pg=STORY.sentences[i];
    if(pg)slot.innerHTML=window.EbaStoryArt.renderScene(pg,i,curStyle);
  });
}
function setStyle(st){
  curStyle=st;
  document.querySelectorAll('[data-style]').forEach(b=>b.classList.toggle('on',b.getAttribute('data-style')===st));
  renderScenes();
}
function toggleLarge(){
  const on=document.getElementById('book').classList.toggle('large-text');
  document.getElementById('lgBtn').classList.toggle('on',on);
}
function togglePace(){
  pace=pace<0.85?0.92:0.75;
  const b=document.getElementById('paceBtn');
  b.textContent=pace<0.85?'Pace 0.75× Calm':'Pace 0.92×';
  b.classList.toggle('on',pace<0.85);
}
function toggleBreath(){
  const dr=document.getElementById('breathDrawer');
  const on=dr.classList.toggle('open');
  document.getElementById('breathBtn').classList.toggle('on',on);
  if(bTimer){clearInterval(bTimer);bTimer=null;}
  if(on){
    const cues=['Breathe in slowly through your nose… (1 · 2 · 3 · 4)','Hold gently and relax your shoulders… (1 · 2 · 3 · 4)','Breathe out softly like blowing a bubble… (1 · 2 · 3 · 4)'];
    let step=0;const el=document.getElementById('breathCue');
    if(el)el.textContent=cues[0];
    bTimer=setInterval(()=>{step++;if(el)el.textContent=cues[step%cues.length];},4000);
  }
}
function stopSpeech(){
  if(kTimer){clearInterval(kTimer);kTimer=null;}
  document.querySelectorAll('.kw.is-spoken').forEach(el=>el.classList.remove('is-spoken'));
  document.querySelectorAll('.prog-fill').forEach(el=>el.style.width='0%');
  try{if(window.speechSynthesis)window.speechSynthesis.cancel();}catch(e){}
}
function goPage(n){
  stopSpeech();
  idx=Math.max(0,Math.min(pages.length-1,n));
  pages.forEach((p,i)=>p.classList.toggle('active',i===idx));
  dots.forEach((d,i)=>d.classList.toggle('on',i===idx));
  document.getElementById('prevBtn').disabled=idx<=0;
  const nb=document.getElementById('nextBtn');
  nb.disabled=idx>=pages.length-1;
  nb.innerHTML='<span>'+(idx===pages.length-2?'Try It! Check-In':'Next page')+'</span>'+ico('arrow_right',14);
  document.getElementById('speakBtn').style.display=idx<STORY.sentences.length?'':'none';
}
function step(d){goPage(idx+d);}
function toggleMode(){
  const b=document.getElementById('book');
  const on=b.classList.toggle('all-mode');
  document.getElementById('modeBtn').innerHTML=ico(on?'book_open':'grid',14)+'<span>'+(on?'Storybook view':'Show all pages')+'</span>';
}
function speakCurrent(){
  stopSpeech();
  const p=pages[idx];
  const txtEl=p&&p.querySelector('.txt');
  const progEl=p&&p.querySelector('.prog-fill');
  if(!txtEl)return;
  const words=[...txtEl.querySelectorAll('.kw')];
  const text=STORY.sentences[idx]?STORY.sentences[idx].text:txtEl.textContent;
  const markWord=(m)=>{
    words.forEach((el,i)=>el.classList.toggle('is-spoken',i===m));
    if(progEl&&words.length)progEl.style.width=Math.round(((m+1)/words.length)*100)+'%';
  };
  let wi=0,bound=false;
  if(words.length)markWord(0);
  kTimer=setInterval(()=>{
    if(bound)return;
    wi++;
    if(wi>=words.length)stopSpeech();
    else markWord(wi);
  },Math.max(190,Math.round(330/pace)));
  if(!window.speechSynthesis)return;
  try{
    const toks=String(text).split(/\\s+/).filter(Boolean);
    const offs=[];let cur=0;
    toks.forEach(tk=>{const pos=String(text).indexOf(tk,cur);offs.push(pos>=0?pos:cur);cur=(pos>=0?pos:cur)+tk.length;});
    const u=new SpeechSynthesisUtterance(text);
    u.rate=pace;u.pitch=1.02;
    const vs=window.speechSynthesis.getVoices?window.speechSynthesis.getVoices():[];
    const chosenName=document.getElementById('voiceSel')?document.getElementById('voiceSel').value:'';
    if(vs.length){
      const picked=chosenName?vs.find(v=>v.name===chosenName):(vs.find(v=>/natural|aria|samantha|google us english/i.test(v.name)&&/^en/i.test(v.lang))||vs.find(v=>/^en-US/i.test(v.lang)));
      if(picked)u.voice=picked;
    }
    u.onboundary=ev=>{
      if(typeof ev.charIndex!=='number')return;
      bound=true;let m=0;
      for(let i=0;i<offs.length;i++){if(offs[i]<=ev.charIndex)m=i;}
      markWord(m);
    };
    u.onend=stopSpeech;u.onerror=stopSpeech;
    window.speechSynthesis.speak(u);
  }catch(e){}
}
function printBook(){
  if(window.EbaStoryArt&&window.EbaStoryArt.openPrintableBooklet){
    window.EbaStoryArt.openPrintableBooklet({content:{...STORY,visual_style:curStyle}});
  }else{window.print();}
}
function pickQuiz(oid){
  const opt=(STORY.comprehension&&STORY.comprehension.options||[]).find(o=>String(o.id)===String(oid));
  if(!opt)return;
  compPct=opt.helpful?100:60;
  document.querySelectorAll('.q-opt').forEach(b=>{
    b.classList.remove('is-helpful','is-coach');
    if(b.getAttribute('data-oid')===String(oid))b.classList.add(opt.helpful?'is-helpful':'is-coach');
  });
  const fb=document.getElementById('qFb');
  fb.textContent=opt.feedback||'Great job practicing together!';
  fb.className='q-fb show '+(opt.helpful?'is-helpful':'is-coach');
}
function setRec(r){
  rec=r;
  document.querySelectorAll('.rec-btn').forEach(b=>b.classList.toggle('on',b.getAttribute('data-rec')===r));
}
async function logHomeRead(){
  const btn=document.getElementById('logHomeBtn');
  const st=document.getElementById('homeStatus');
  btn.disabled=true;btn.textContent='Saving…';
  try{
    const res=await fetch('/s/'+encodeURIComponent(STORY_TOKEN)+'/read-log',{
      method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({pin:STORY_PIN,comprehension_pct:compPct,receptivity:rec,notes:(document.getElementById('homeNote').value||'').trim()})
    });
    const d=await res.json();
    if(!res.ok)throw new Error(d.error||'Could not save');
    st.innerHTML=ico('check',14)+' <span>Home read logged for your BCBA! Total home reads: '+(d.homeReads!=null?d.homeReads:(d.readStats?d.readStats.homeReads:1))+'</span>';
    btn.innerHTML=ico('check',14)+'<span>Logged for BCBA</span>';
  }catch(e){
    st.style.color='#b51f4a';st.textContent='Could not save home read: '+(e.message||'Try again');
    btn.disabled=false;btn.innerHTML=ico('home',14)+'<span>Log Home Read for BCBA</span>';
  }
}
hydrateChromeIcons();
renderScenes();
populateVoices();
if(window.speechSynthesis&&window.speechSynthesis.onvoiceschanged!==undefined){window.speechSynthesis.onvoiceschanged=populateVoices;}
window.addEventListener('keydown',e=>{
  if(/INPUT|TEXTAREA|SELECT/.test((document.activeElement&&document.activeElement.tagName)||''))return;
  if(e.key==='ArrowRight')step(1);else if(e.key==='ArrowLeft')step(-1);
});
</script></body></html>`
  };
}

// ---------- server ----------
function isServerBehindClientSignature(clientSig) {
  if (!clientSig || typeof clientSig !== 'string') return false;
  const curSnap = db.exportSnapshot ? db.exportSnapshot() : null;
  if (!curSnap || !curSnap.signature) return false;
  if (curSnap.signature === clientSig) return false;
  const parseSig = (sigStr) => {
    const map = {};
    String(sigStr).split('|').forEach((part) => {
      const [t, len, maxId, verSum] = part.split(':');
      if (t) map[t] = { len: Number(len) || 0, maxId: Number(maxId) || 0, verSum: Number(verSum) || 0 };
    });
    return map;
  };
  const clientMap = parseSig(clientSig);
  const serverMap = parseSig(curSnap.signature);
  for (const t of Object.keys(clientMap)) {
    const cInfo = clientMap[t];
    const sInfo = serverMap[t] || { len: 0, maxId: 0, verSum: 0 };
    if (cInfo.len > sInfo.len || cInfo.maxId > sInfo.maxId || cInfo.verSum > sInfo.verSum) {
      return true;
    }
  }
  return false;
}

async function readRawBody(req, maxBytes = 65536) {
  if (typeof req.body === 'string') return req.body.slice(0, maxBytes);
  if (Buffer.isBuffer(req.body)) return req.body.toString('utf8').slice(0, maxBytes);
  if (req.body && typeof req.body === 'object') return new URLSearchParams(req.body).toString();
  let raw = '';
  for await (const ch of req) {
    raw += ch;
    if (raw.length > maxBytes) bad(413, 'Too large');
  }
  return raw;
}

async function readJsonBody(req, maxBytes = 5e6) {
  if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return { ...req.body };
  }
  let raw = typeof req.body === 'string' ? req.body : (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
  if (!raw && req.body === undefined) {
    for await (const ch of req) {
      raw += ch;
      if (raw.length > maxBytes) bad(413, 'Too large');
    }
  }
  if (!raw) return {};
  try { return JSON.parse(raw); } catch { bad(400, 'Invalid JSON body'); }
}

function isWriteRequestMethod(method) {
  return method === 'POST' || method === 'PUT' || method === 'PATCH' || method === 'DELETE';
}

function isPhiReadAuditPath(pathname) {
  return (
    pathname === '/api/clients' ||
    /^\/api\/clients\/\d+(?:\/|$)/.test(pathname) ||
    /^\/api\/sessions\/\d+(?:\/timeline)?$/.test(pathname) ||
    pathname === '/api/notes' ||
    /^\/api\/goals\/\d+$/.test(pathname) ||
    /^\/api\/behaviors\/\d+$/.test(pathname) ||
    /^\/api\/behavior-events\/\d+$/.test(pathname) ||
    /^\/api\/reauth-reports\/\d+$/.test(pathname) ||
    pathname === '/api/schedule' ||
    pathname === '/api/schedule/bundle' ||
    /^\/api\/appointments\/\d+\/details$/.test(pathname) ||
    pathname === '/api/supervision' ||
    pathname === '/api/schedule/drive-time' ||
    pathname === '/api/v1/rcm/overview' ||
    pathname === '/api/v1/claims' ||
    pathname === '/api/v1/patient-insurance' ||
    pathname === '/api/v1/authorizations' ||
    pathname === '/api/v1/billing-entries' ||
    pathname === '/api/v1/client-billing' ||
    pathname === '/api/v1/invoices' ||
    pathname === '/api/v1/reports/export-csv' ||
    pathname === '/api/v1/denials' ||
    pathname === '/api/v1/clients' ||
    pathname === '/api/v1/appointments' ||
    /^\/api\/v1\/sessions\/\d+$/.test(pathname) ||
    /^\/api\/v1\/claims\/[^/]+(?:\/edi|\/status)?$/.test(pathname)
  );
}

async function handler(req, res) {
  const url = new URL(req.url, 'http://x');
  const proto = String(req.headers['x-forwarded-proto'] || (ON_VERCEL ? 'https' : 'http')).split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || `localhost:${PORT}`).split(',')[0].trim();
  const reqOrigin = `${proto}://${host}`;
  const clientIp = extractClientIp(req);
  const clientUa = String(req.headers['user-agent'] || '').slice(0, 180);
  const cookies = Object.fromEntries(
    (req.headers.cookie || '')
      .split(';')
      .map((c) => c.trim())
      .filter(Boolean)
      .map((c) => {
        const idx = c.indexOf('=');
        return idx === -1 ? [c, ''] : [c.slice(0, idx), c.slice(idx + 1)];
      })
  );
  let fbtToken = '';
  if (cookies.fbt) {
    try { fbtToken = decodeURIComponent(cookies.fbt); } catch (e) { fbtToken = cookies.fbt; }
  }
  let authedUser = null;
  let pendingWriteAudit = null;
  let auditRouteLabel = '';
  try {
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      if (ON_VERCEL && ALLOW_CLIENT_VAULT) {
        const diskSnap = FB.loadVaultSnapshot();
        if (diskSnap && typeof db.mergeSnapshot === 'function') {
          db.mergeSnapshot(sanitizeSnapshotForMerge(diskSnap));
          enforceSuperAdminPolicy();
        }
      }
      let b = {};
      let rawBody = '';
      if (req.body !== undefined && req.body !== null && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
        b = { ...req.body }; // pre-parsed by Vercel
        rawBody = typeof req.rawBody === 'string' ? req.rawBody : JSON.stringify(req.body);
      } else if (req.method !== 'GET' && req.method !== 'HEAD') {
        let body = typeof req.body === 'string' ? req.body : (Buffer.isBuffer(req.body) ? req.body.toString('utf8') : '');
        if (!body && req.body === undefined) {
          for await (const ch of req) {
            body += ch;
            if (body.length > 5e6) bad(413, 'Too large');
          }
        }
        rawBody = body;
        b = body ? JSON.parse(body) : {};
      }

      const authHeader = String(req.headers.authorization || '');
      let nativeSession = null;
      if (/^Bearer(?:\s|$)/i.test(authHeader) && NATIVE_ENABLED && isFieldPath(url.pathname)) {
        if (cookies.tok) bad(400, 'Use one authentication transport.', 'INVALID_AUTH_TRANSPORT');
        nativeSession = deviceSessions.authenticate(authHeader.slice(7), validateNativeUser);
      }
      const sessCheck = nativeSession
        ? { valid: true, uid: nativeSession.user.id, jti: nativeSession.jti }
        : validateActiveSession(cookies.tok, cookies.ebs || '', { ip: clientIp, userAgent: clientUa });
      const uid = sessCheck.valid ? sessCheck.uid : null;
      const ctx = {
        tok: cookies.tok,
        jti: sessCheck.jti || '',
        fbt: fbtToken,
        query: Object.fromEntries(url.searchParams.entries()),
        headers: req.headers || {},
        rawBody,
        origin: reqOrigin,
        ip: clientIp,
        userAgent: clientUa
      };

      // SECURITY (HIPAA): Never accept client-side vault snapshots in production/PostgreSQL mode,
      // and in demo sandbox mode strictly require a valid server-issued HMAC signature!
      if (b && b._clientVault && typeof b._clientVault === 'object') {
        if (uid && ALLOW_CLIENT_VAULT && verifyVaultPayload(b._clientVault)) {
          const cleanClientSnap = sanitizeSnapshotForMerge(b._clientVault);
          if (typeof db.mergeSnapshot === 'function') {
            db.mergeSnapshot(cleanClientSnap);
          } else if (typeof db.importSnapshot === 'function') {
            db.importSnapshot(cleanClientSnap);
          }
          enforceSuperAdminPolicy();
        }
        delete b._clientVault;
      }

      // SECURITY: Strictly resolve user ONLY by verified session cookie uid (and server-HMAC-signed HttpOnly `ebs` on stateless Vercel MemoryDB; never trust client-supplied headers!)
      ctx.nativeSession = Boolean(nativeSession);
      let user = nativeSession?.user || (uid ? rehydrateStatelessUserIfNeeded(uid, sessCheck.sealed) : null);
      if (user && String(user.status || 'active') === 'disabled') {
        if (sessCheck.jti) {
          try { run('UPDATE user_sessions SET revoked_at=? WHERE jti=?', new Date().toISOString(), sessCheck.jti); } catch (e) {}
        }
        res.writeHead(401, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
        return res.end(JSON.stringify({ error: 'Your account has been deactivated by your clinic administrator.', code: 'ACCOUNT_DISABLED' }));
      }
      authedUser = user;

      // SECURITY (CSRF Defense-in-Depth): Block cross-site state-changing requests authenticated by cookies
      if (isWriteRequestMethod(req.method) && cookies.tok) {
        const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
        const allowedHosts = new Set([String(host || '').toLowerCase()]);
        if (process.env.APP_BASE_URL) {
          try { allowedHosts.add(new URL(process.env.APP_BASE_URL).host.toLowerCase()); } catch (e) {}
        }
        let csrfBlocked = fetchSite === 'cross-site';
        if (!csrfBlocked && req.headers.origin) {
          try {
            const oHost = new URL(String(req.headers.origin)).host.toLowerCase();
            if (!allowedHosts.has(oHost)) csrfBlocked = true;
          } catch (e) { csrfBlocked = true; }
        } else if (!csrfBlocked && req.headers.referer) {
          try {
            const rHost = new URL(String(req.headers.referer)).host.toLowerCase();
            if (!allowedHosts.has(rHost)) csrfBlocked = true;
          } catch (e) { csrfBlocked = true; }
        }
        if (csrfBlocked) {
          logAudit(user, { entity_type: 'security', action: 'CSRF_BLOCKED', outcome: 'DENIED', ip_address: clientIp, user_agent: clientUa, details: `Blocked cross-site ${req.method} ${url.pathname}` });
          res.writeHead(403, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
          return res.end(JSON.stringify({ error: 'Cross-site state-changing request blocked (CSRF protection).', code: 'CSRF_BLOCKED' }));
        }
      }

      // Multi-instance Cloud Firestore synchronization (demo/stateless sandbox ONLY; disabled on PostgreSQL/production)
      const isWriteReq = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method);
      const skipPrePullRoute = ['/api/login', '/api/auth/register', '/api/auth/mfa/verify', '/api/logout', '/api/firebase/status', '/api/firebase/sync', '/api/config/public', '/api/health'].includes(url.pathname);
      if (ALLOW_CLIENT_VAULT && !skipPrePullRoute) {
        let needsCloudPull = !cloudHydrated || isWriteReq || (req.method === 'GET' && (Date.now() - lastCloudPullAtMs > 1200));
        if (!needsCloudPull && req.method === 'GET') {
          if (url.pathname.startsWith('/api/sessions/')) {
            const reqSid = +(url.pathname.split('/')[3] || 0);
            if (reqSid > 0 && reqSid < 100000 && !get('SELECT 1 x FROM sessions WHERE id=?', reqSid)) needsCloudPull = true;
          } else if (url.pathname.startsWith('/api/clients/')) {
            const reqCid = +(url.pathname.split('/')[3] || 0);
            if (reqCid > 0 && reqCid < 100000 && !get('SELECT 1 x FROM clients WHERE id=?', reqCid)) needsCloudPull = true;
          }
        }
        if (needsCloudPull) {
          const pulled = await pullCloudSnapshotNow({
            user,
            fbtToken,
            emailHint: (user && user.email) || ''
          });
          if (pulled && !user && uid) {
            user = rehydrateStatelessUserIfNeeded(uid, sessCheck.sealed);
            authedUser = user;
          }
        }
      }

      const staffMfa = user && requiresStaffMfa(user);
      const mfaVerified = staffMfa && ctx.jti.startsWith('ses_mfa_') &&
        Boolean(get('SELECT id FROM users WHERE id=? AND mfa_enabled=1 AND mfa_secret<>?', user.id, ''));
      ctx.mfaEnrollment = Boolean(staffMfa && !mfaVerified && ctx.jti.startsWith('ses_enroll_'));
      const clientSigHeader = req.headers['x-eba-vault-sig'];
      if (req.method === 'GET' && user && user.role !== 'PARENT' && ALLOW_CLIENT_VAULT && clientSigHeader && url.pathname !== '/api/firebase/status' && url.pathname !== '/api/config/public' && url.pathname !== '/api/health' && isServerBehindClientSignature(clientSigHeader)) {
        res.writeHead(409, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
        return res.end(JSON.stringify({ error: 'VAULT_SYNC_REQUIRED', coldStartNeedsVault: true }));
      }

      for (const r of routes) {
        if (r.m !== req.method) continue; const m = r.re.exec(url.pathname); if (!m) continue;
        auditRouteLabel = `${r.m} ${r.path}`;
        if (!user && !r.public) {
          if (sessCheck.code === 'IDLE_TIMEOUT' || sessCheck.code === 'SESSION_REVOKED') {
            res.writeHead(401, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
            return res.end(JSON.stringify({ error: sessCheck.reason, code: sessCheck.code }));
          }
          bad(401, 'Login required', r.path.startsWith('/api/v1/') ? 'AUTHENTICATION_REQUIRED' : undefined);
        }
        if (PRODUCTION_MODE && user && user.role === 'PARENT' && !r.public && !caregiverRoutes.has(`${r.m} ${r.path}`)) {
          bad(403, 'This feature is available to clinic staff.');
        }
        const enrollmentRoute = ['/api/me', '/api/auth/mfa/status', '/api/auth/mfa/setup', '/api/auth/mfa/enable', '/api/auth/change-password'].includes(r.path);
        if (staffMfa && !mfaVerified && !r.public && r.path !== '/api/logout' && !(ctx.mfaEnrollment && enrollmentRoute)) {
          if (ctx.mfaEnrollment) bad(403, 'Staff must complete MFA enrollment to access the clinical workspace.', 'MFA_ENROLLMENT_REQUIRED');
          bad(401, 'Staff must sign in and complete MFA to access the clinical workspace.');
        }
        if (user && user.role !== 'OWNER' && user.role !== 'SUPER_ADMIN' && !r.public && r.path !== '/api/logout' && !(ctx.mfaEnrollment && enrollmentRoute) && isLicenseLockedOut(getEffectiveLicenseForUser(user))) {
          bad(403, 'Software License Expired or Suspended (Hard Lockout). Non-Owner access is locked until the Practice Owner renews the clinic license key.');
        }
        const routeUser = r.public && staffMfa && !mfaVerified ? null : user;
        const params = m.groups || {};
        const auditRequest = PRODUCTION_MODE && routeUser && !r.public && r.path !== '/api/logout' &&
          !(ctx.mfaEnrollment && req.method === 'GET');
        const id = /^\d+$/.test(params.id || '') ? Number(params.id) : null;
        const entityType = r.path.split('/')[2];
        const requestEvent = auditRequest ? {
          client_id: entityType === 'clients' ? id : null,
          session_id: entityType === 'sessions' ? id : null,
          entity_type: entityType,
          entity_id: id,
          phi_access: entityType === 'auth' ? 0 : 1,
          ip_address: clientIp,
          user_agent: clientUa,
          request: `${req.method} ${r.path} [${crypto.randomUUID()}]`
        } : null;
        if (requestEvent && isWriteReq) {
          logAudit(routeUser, { ...requestEvent, action: 'API_WRITE_ATTEMPT', outcome: 'ATTEMPTED', required: true });
          pendingWriteAudit = requestEvent;
        }
        const action = r.path.startsWith('/api/sessions/:id/') ? r.path.slice('/api/sessions/:id/'.length) : '';
        const out = isWriteReq && serializedSessionOperations.has(action)
          ? clinicalTransaction(r.path, params.id, () => r.fn(routeUser, b, params, ctx))
          : await r.fn(routeUser, b, params, ctx);

        if (requestEvent) {
          const exported = req.method === 'GET' && /export-csv$|\/edi$|\/837p$|-report$|\/billing-snapshot$|\/clinics\/[^/]+\/export$|\/audit-logs\/export$|\/goal-summary$/.test(r.path);
          logAudit(routeUser, {
            ...requestEvent,
            action: isWriteReq ? 'API_WRITE' : exported ? 'PHI_EXPORT' : 'PHI_READ',
            required: !isWriteReq
          });
          pendingWriteAudit = null;
        } else if (!PRODUCTION_MODE && user && req.method === 'GET' && isPhiReadAuditPath(url.pathname)) {
          const pathParts = url.pathname.split('/');
          const seg2 = pathParts[2] || '';
          const entId = Number(pathParts[3]) || null;
          const isExport = /export-csv|-report|goal-summary|audit-logs\/export|\/export$/i.test(url.pathname);
          logAudit(user, {
            client_id: seg2 === 'clients' ? entId : (out && out.session ? out.session.client_id : null),
            session_id: seg2 === 'sessions' ? entId : null,
            entity_type: seg2 || 'phi',
            entity_id: entId,
            action: isExport ? 'PHI_EXPORT' : 'PHI_READ',
            phi_access: 1,
            ip_address: clientIp,
            user_agent: clientUa,
            details: `${user.role} accessed ${url.pathname}`
          });
        }

        let snap = null;
        if (ALLOW_CLIENT_VAULT && ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method) && url.pathname !== '/api/logout') {
          snap = FB.saveVaultSnapshot(db);
          const safeSnap = stripSuperAdminFromClientSnapshot(snap);
          const alreadySyncedRoute = ['/api/login', '/api/auth/register', '/api/firebase/sync'].includes(url.pathname);
          if (!alreadySyncedRoute && safeSnap && user && user.role !== 'PARENT') {
            const writeIdToken = await FB.getValidIdToken({
              uid: user.firebase_uid,
              email: user.email,
              refreshToken: fbtToken
            });
            if (writeIdToken) {
              await FB.firestorePushSnapshot(writeIdToken, safeSnap, {
                updatedBy: user.email,
                clinicId: getUserClinicId(user),
                role: user.role,
                forceAll: Boolean(ctx && ctx.forceCloudSyncAll)
              });
            }
          }
          if (req.headers['x-eba-client-vault'] === '1' && safeSnap && user && (isPlatformAdmin(user) || getUserClinicId(user) === 1) && out && typeof out === 'object' && !Array.isArray(out) && !out.snapshot) {
            out._vaultSnapshot = safeSnap;
          }
        }
        const h = {
          'Content-Type': 'application/json',
          'X-EBA-API-Contract': '1',
          'Cache-Control': 'no-cache, no-store, must-revalidate',
          ...SECURITY_HEADERS,
          ...(ctx.extraHeaders || {})
        };
        if (ctx.setCookie) {
          h['Set-Cookie'] = ctx.setCookie;
        } else if (ALLOW_STATELESS_SESSION_CARRYOVER && user && sessCheck.valid && sessCheck.needsCookieRefresh && url.pathname !== '/api/logout') {
          const refreshedEbs = buildSealedSessionCookie(
            user,
            sessCheck.jti,
            sessCheck.exp,
            (sessCheck.sealed && sessCheck.sealed.iat) || Date.now(),
            Date.now(),
            ctx,
            sessCheck.uid
          );
          if (refreshedEbs) h['Set-Cookie'] = refreshedEbs;
        }
        if (snap && snap.signature && ALLOW_CLIENT_VAULT) h['X-EBA-Vault-Sig'] = snap.signature;
        res.writeHead(ctx.statusCode || 200, h); return res.end(JSON.stringify(out));
      }
      bad(404, 'Unknown endpoint');
    }
    if (url.pathname === '/s' || url.pathname.startsWith('/s/')) {
      if (PRODUCTION_MODE) bad(410, 'Sign in to the caregiver portal to view shared stories.');
      const restPath = url.pathname.slice(3);
      if (!restPath) bad(404, 'Unknown endpoint');
      if (req.method === 'POST' && restPath.endsWith('/read-log')) {
        const storyTok = restPath.slice(0, -'/read-log'.length);
        checkRateLimit(`story_read:${clientIp || 'anon'}:${storyTok}`, 20, 300000);
        const s = get('SELECT * FROM stories WHERE token=? AND status=\'shared\'', storyTok);
        if (!s) { res.writeHead(404, { 'Content-Type': 'application/json', ...SECURITY_HEADERS }); return res.end(JSON.stringify({ error: 'Story not found' })); }
        if (s.expires_at && new Date(s.expires_at).getTime() < Date.now()) { res.writeHead(410, { 'Content-Type': 'application/json', ...SECURITY_HEADERS }); return res.end(JSON.stringify({ error: 'Link expired' })); }
        const body = await readJsonBody(req, 65536);
        if (s.access_pin && !MFA.timingSafeEqualStr(String((body && body.pin) || '').trim(), String(s.access_pin).trim())) {
          checkRateLimit(`story_pin:${clientIp || 'anon'}:${storyTok}`, 10, 300000);
          res.writeHead(403, { 'Content-Type': 'application/json', ...SECURITY_HEADERS });
          return res.end(JSON.stringify({ error: 'PIN required' }));
        }
        const logs = Array.isArray(parse(s.read_logs)) ? parse(s.read_logs) : [];
        const rawPct = body && body.comprehension_pct !== undefined && body.comprehension_pct !== null ? Math.max(0, Math.min(100, Math.round(Number(body.comprehension_pct)))) : null;
        const receptivity = ['Engaged', 'Calm', 'Neutral', 'Needed Break'].includes(body && body.receptivity) ? body.receptivity : 'Engaged';
        logs.push({
          id: 'rl_' + crypto.randomBytes(6).toString('hex'),
          ts: new Date().toISOString(),
          reader_name: 'Caregiver (Home Link)',
          reader_role: 'PARENT',
          setting: 'Home',
          comprehension_pct: rawPct,
          receptivity,
          notes: String((body && body.notes) || '').trim().slice(0, 240)
        });
        run('UPDATE stories SET read_logs=? WHERE id=?', JSON.stringify(logs.slice(-60)), s.id);
        res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
        return res.end(JSON.stringify({ ok: true, homeReads: logs.filter((l) => l.reader_role === 'PARENT').length }));
      }
      const storyTok = restPath;
      let pinParam = url.searchParams.get('pin') || '';
      if (req.method === 'POST') {
        const rawForm = await readRawBody(req, 4096);
        const ct = String(req.headers['content-type'] || '').toLowerCase();
        if (ct.includes('application/json')) {
          try { pinParam = String((JSON.parse(rawForm) || {}).pin || ''); } catch (e) {}
        } else {
          pinParam = String(new URLSearchParams(rawForm).get('pin') || '');
        }
      }
      if (pinParam) {
        checkRateLimit(`story_pin:${clientIp || 'anon'}:${storyTok}`, 10, 300000);
      }
      const sp = storyPage(storyTok, pinParam);
      res.writeHead(sp.status, {
        'Content-Type': 'text/html; charset=utf-8',
        'Referrer-Policy': 'no-referrer',
        'X-Robots-Tag': 'noindex, nofollow',
        'Cache-Control': 'no-store',
        'X-Content-Type-Options': 'nosniff',
        'X-Frame-Options': 'DENY',
        'Content-Security-Policy': SECURITY_HEADERS['Content-Security-Policy']
      });
      return res.end(sp.html);
    }
    if (API_ONLY) bad(404, 'Unknown endpoint');
    return serveWeb(req, res, url);
  } catch (e) {
    const status = (typeof e.code === 'number' && e.code >= 100 && e.code <= 599) ? e.code : 500;
    if (pendingWriteAudit) {
      logAudit(authedUser, { ...pendingWriteAudit, action: 'API_WRITE', outcome: status === 403 ? 'DENIED' : 'FAILED' });
    }
    if (status === 403 && authedUser) {
      logAudit(authedUser, { entity_type: 'access_control', action: 'ACCESS_DENIED', outcome: 'DENIED', request: auditRouteLabel, phi_access: url.pathname.startsWith('/api/clients') ? 1 : 0, ip_address: clientIp, user_agent: clientUa, details: `403 denied on ${req.method} ${url.pathname}: ${e.message || ''}` });
    }
    const safeMsg = status >= 500 ? 'Internal Server Error' : (e.message || 'Request failed');
    const errBody = { error: safeMsg };
    if (status < 500 && e.apiCode) errBody.code = e.apiCode;
    res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...SECURITY_HEADERS }); res.end(JSON.stringify(errBody));
  }
}

module.exports = handler;
if (require.main === module) http.createServer(handler).listen(PORT, process.env.EBA_BIND_HOST, () => console.log(`EBA running at http://localhost:${PORT}`));
