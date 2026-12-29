# Cloud SQL Backup & Restore Drill Log (Stage B & Quarterly SOP 6)

> **HIPAA Requirement (`45 CFR §164.308(a)(7)(ii)(D)`):** Maintain and regularly test contingency plan data backup and recovery procedures. Complete one full restore drill **before onboarding Clinic #1** and **quarterly (every 90 days)** thereafter.

---

## How to Run the Drill (Automated or Console)

### Option 1: Automated CLI Drill (`scripts/gcp-backup-restore-drill.sh`)
```bash
export GCP_PROJECT_ID="eba-clinical-prod"
export GCP_REGION="us-central1"
bash scripts/gcp-backup-restore-drill.sh
```

### Option 2: Manual GCP Console Drill
1. Open **GCP Console → Cloud SQL → `eba-pg-prod` → Backups** and click **Create Backup** (on-demand).
2. Restore that backup to a temporary private-IP PostgreSQL 16 instance (e.g., `eba-restore-drill-YYYYMMDD`).
3. Connect via **Cloud SQL Studio** (database `eba_clinical`) and run the verification SQL below.
4. Confirm all checks pass, **delete the temporary instance immediately**, and record the entry in the table below.

### Required Verification SQL
```sql
SELECT version, applied_at FROM schema_migrations ORDER BY version;
SELECT COUNT(*) AS clinic_count FROM clinics;
SELECT COUNT(*) AS audit_log_count FROM audit_logs;
SELECT trigger_name
  FROM information_schema.triggers
 WHERE event_object_table = 'audit_logs'
   AND trigger_name = 'trg_audit_logs_immutable';
```

**Pass Criteria:**
- `schema_migrations` contains `001_hipaa_postgres_schema`, `002_reauth_reports`, `003_hipaa_production_hardening`, and `004_clinical_staff_profiles`.
- `clinics` and `audit_logs` counts match production expectations.
- `trg_audit_logs_immutable` trigger is active on `audit_logs`.
- Temporary instance is confirmed deleted (no lingering PHI copy or ongoing billing).

---

## Executed Restore Drill Log

| Date (UTC) | Operator | Prod Instance | Backup ID | Temp Instance Status | Restore Duration | Verification Results | Result |
|---|---|---|---|---|---|---|---|
| *Example: 2026-12-30* | *Founder* | *eba-pg-prod* | *1735560000000* | *eba-restore-drill-20261230 (deleted)* | *4m 18s* | *Migrations 001–004, clinics=1, audit_logs=42, trigger active* | *TEMPLATE* |
| | | | | | | | |
| | | | | | | | |
| | | | | | | | |
| | | | | | | | |

---

## Retention & Review
- Archive a copy of this completed log in your encrypted HIPAA Compliance Binder (`04-Backup-Restore-Drill-Logs/`).
- Keep restore drill records for at least **6 years** (`45 CFR §164.530(j)`).
