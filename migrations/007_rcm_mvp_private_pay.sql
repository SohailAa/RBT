-- 007_rcm_mvp_private_pay.sql
-- Integrated ABA Billing Module MVP Extensions:
-- 1. Client Billing Profiles (billing responsibility, billing address, private-pay rates, invoice preferences)
-- 2. Private-Pay Invoices, Service Lines, and Immutable Payments (strictly distinct from Insurance Claims AR)
-- 3. Billing Entry Lifecycle columns (appointment_id, billing_type, review_status, invoice_id, Owner/Admin override audit)

ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS appointment_id BIGINT;
ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS billing_type TEXT NOT NULL DEFAULT 'insurance';
ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS review_status TEXT NOT NULL DEFAULT 'draft';
ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS invoice_id BIGINT;
ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS override_reason TEXT NOT NULL DEFAULT '';
ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS override_by TEXT NOT NULL DEFAULT '';
ALTER TABLE rcm_billing_lines ADD COLUMN IF NOT EXISTS override_at TEXT NOT NULL DEFAULT '';

CREATE TABLE IF NOT EXISTS rcm_client_billing_profiles (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  billing_responsibility TEXT NOT NULL DEFAULT 'insurance',
  billing_address TEXT NOT NULL DEFAULT '',
  invoice_recipient_name TEXT NOT NULL DEFAULT '',
  invoice_email TEXT NOT NULL DEFAULT '',
  invoice_frequency TEXT NOT NULL DEFAULT 'monthly',
  payment_terms_days INTEGER NOT NULL DEFAULT 15,
  private_pay_rate NUMERIC(12, 2) NOT NULL DEFAULT 22.00,
  private_pay_cpt_rates_json TEXT NOT NULL DEFAULT '{"97151":42,"97153":22,"97155":38,"97156":35}',
  notes TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT '',
  UNIQUE (clinic_id, client_id)
);
CREATE INDEX IF NOT EXISTS idx_rcm_cbp_clinic_client ON rcm_client_billing_profiles (clinic_id, client_id);

CREATE TABLE IF NOT EXISTS rcm_private_invoices (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  client_id BIGINT NOT NULL REFERENCES clients(id) ON DELETE CASCADE,
  invoice_number TEXT NOT NULL UNIQUE,
  issue_date TEXT NOT NULL DEFAULT '',
  due_date TEXT NOT NULL DEFAULT '',
  subtotal NUMERIC(12, 2) NOT NULL DEFAULT 0,
  adjustments_total NUMERIC(12, 2) NOT NULL DEFAULT 0,
  total_amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  amount_paid NUMERIC(12, 2) NOT NULL DEFAULT 0,
  balance_due NUMERIC(12, 2) NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'draft',
  recipient_name TEXT NOT NULL DEFAULT '',
  billing_address TEXT NOT NULL DEFAULT '',
  invoice_email TEXT NOT NULL DEFAULT '',
  notes TEXT NOT NULL DEFAULT '',
  sent_at TEXT NOT NULL DEFAULT '',
  voided_at TEXT NOT NULL DEFAULT '',
  void_reason TEXT NOT NULL DEFAULT '',
  history_json TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL DEFAULT '',
  updated_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_pinv_clinic_status ON rcm_private_invoices (clinic_id, status, due_date);

CREATE TABLE IF NOT EXISTS rcm_private_invoice_lines (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  invoice_id BIGINT NOT NULL REFERENCES rcm_private_invoices(id) ON DELETE CASCADE,
  billing_line_id BIGINT REFERENCES rcm_billing_lines(id) ON DELETE SET NULL,
  session_id BIGINT,
  service_date TEXT NOT NULL DEFAULT '',
  cpt_code TEXT NOT NULL DEFAULT '97153',
  description TEXT NOT NULL DEFAULT '',
  units NUMERIC(10, 2) NOT NULL DEFAULT 0,
  rate NUMERIC(12, 2) NOT NULL DEFAULT 0,
  adjustment NUMERIC(12, 2) NOT NULL DEFAULT 0,
  line_total NUMERIC(12, 2) NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_rcm_pinv_lines_inv ON rcm_private_invoice_lines (clinic_id, invoice_id);

CREATE TABLE IF NOT EXISTS rcm_private_invoice_payments (
  id BIGSERIAL PRIMARY KEY,
  uuid TEXT NOT NULL UNIQUE,
  clinic_id BIGINT NOT NULL DEFAULT 1,
  invoice_id BIGINT NOT NULL REFERENCES rcm_private_invoices(id) ON DELETE CASCADE,
  payment_date TEXT NOT NULL DEFAULT '',
  amount NUMERIC(12, 2) NOT NULL DEFAULT 0,
  method TEXT NOT NULL DEFAULT 'card',
  reference TEXT NOT NULL DEFAULT '',
  note TEXT NOT NULL DEFAULT '',
  is_reversal INTEGER NOT NULL DEFAULT 0,
  reversed_payment_id BIGINT,
  recorded_by TEXT NOT NULL DEFAULT '',
  recorded_at TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_rcm_pinv_pay_inv ON rcm_private_invoice_payments (clinic_id, invoice_id, recorded_at DESC);
