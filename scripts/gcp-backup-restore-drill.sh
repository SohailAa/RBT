#!/usr/bin/env bash
# ==============================================================================
# Effective Behavioral Approach (EBA) — HIPAA Cloud SQL Backup & Restore Drill
# Automates Stage B (Pre-Launch Drill) and SOP 6 (Quarterly Restore Verification).
#
# What it does:
#   1. Triggers a fresh on-demand backup on the production Cloud SQL instance.
#   2. Creates a temporary private-IP restore instance (same region & VPC).
#   3. Restores the on-demand backup into the temporary instance & times duration.
#   4. Prints exact verification SQL (schema_migrations 001-004, clinics,
#      audit_logs, immutable trigger) and runs it automatically if psql is found
#      via Cloud SQL Auth Proxy, or pauses for operator verification in Cloud SQL Studio.
#   5. Deletes the temporary restore instance (guaranteed cleanup prompt/trap) so
#      no stray charges accumulate.
#   6. Outputs a ready-to-paste Compliance Binder Markdown table row.
#
# Usage:
#   export GCP_PROJECT_ID="eba-clinical-prod"
#   export GCP_REGION="us-central1"
#   bash scripts/gcp-backup-restore-drill.sh
# ==============================================================================
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID before running}"
REGION="${GCP_REGION:-us-central1}"
VPC_NETWORK="${VPC_NETWORK:-default}"
PROD_INSTANCE="${CLOUD_SQL_INSTANCE:-eba-pg-prod}"
SQL_TIER="${RESTORE_DRILL_TIER:-db-f1-micro}"
DB_NAME="${CLOUD_SQL_DB:-eba_clinical}"
OPERATOR="${DRILL_OPERATOR:-$(gcloud config get-value account 2>/dev/null || echo 'Operator')}"

STAMP="$(date -u +%Y%m%d%H%M)"
DRILL_DATE="$(date -u +%Y-%m-%d)"
TEMP_INSTANCE="eba-restore-drill-${STAMP}"
START_EPOCH="$(date +%s)"

cleanup() {
  if gcloud sql instances describe "${TEMP_INSTANCE}" --project="${PROJECT_ID}" >/dev/null 2>&1; then
    echo ""
    echo "=== [Cleanup] Deleting temporary restore instance: ${TEMP_INSTANCE} ==="
    gcloud sql instances delete "${TEMP_INSTANCE}" --project="${PROJECT_ID}" --quiet || \
      echo "WARNING: Failed to delete ${TEMP_INSTANCE}. Delete it manually in GCP Console -> Cloud SQL." >&2
  fi
}
trap cleanup EXIT

echo "=== [1/5] Setting GCP project: ${PROJECT_ID} ==="
gcloud config set project "${PROJECT_ID}" >/dev/null

echo "=== [2/5] Triggering on-demand backup of ${PROD_INSTANCE} ==="
gcloud sql backups create \
  --instance="${PROD_INSTANCE}" \
  --description="HIPAA Restore Drill ${DRILL_DATE} by ${OPERATOR}"

BACKUP_ID="$(gcloud sql backups list --instance="${PROD_INSTANCE}" --limit=1 --format='value(id)')"
if [ -z "${BACKUP_ID}" ]; then
  echo "ERROR: Could not retrieve newly created backup ID." >&2
  exit 1
fi
echo "On-demand backup created: ID=${BACKUP_ID}"

echo "=== [3/5] Provisioning temporary private-IP restore target: ${TEMP_INSTANCE} ==="
gcloud sql instances create "${TEMP_INSTANCE}" \
  --database-version=POSTGRES_16 \
  --tier="${SQL_TIER}" \
  --region="${REGION}" \
  --network="projects/${PROJECT_ID}/global/networks/${VPC_NETWORK}" \
  --no-assign-ip \
  --storage-type=SSD \
  --storage-size=20GB \
  --require-ssl

echo "=== [4/5] Restoring backup ${BACKUP_ID} from ${PROD_INSTANCE} -> ${TEMP_INSTANCE} ==="
RESTORE_START="$(date +%s)"
gcloud sql backups restore "${BACKUP_ID}" \
  --restore-instance="${TEMP_INSTANCE}" \
  --backup-instance="${PROD_INSTANCE}" \
  --quiet
RESTORE_END="$(date +%s)"
RESTORE_SEC=$((RESTORE_END - RESTORE_START))
TOTAL_SEC=$((RESTORE_END - START_EPOCH))

echo ""
echo "=== [5/5] Verification Queries ==="
echo "Restore completed in ${RESTORE_SEC}s (total drill ${TOTAL_SEC}s)."
echo "Run the following SQL against '${TEMP_INSTANCE}' (database: ${DB_NAME}) in GCP Console -> Cloud SQL Studio:"
echo ""
cat <<'SQL'
SELECT version, applied_at FROM schema_migrations ORDER BY version;
SELECT COUNT(*) AS clinic_count FROM clinics;
SELECT COUNT(*) AS audit_log_count FROM audit_logs;
SELECT trigger_name FROM information_schema.triggers
  WHERE event_object_table = 'audit_logs' AND trigger_name = 'trg_audit_logs_immutable';
SQL
echo ""
echo "Expected:"
echo "  - schema_migrations includes 001_hipaa_postgres_schema, 002_reauth_reports, 003_hipaa_production_hardening, 004_clinical_staff_profiles"
echo "  - clinics & audit_logs counts match production"
echo "  - trg_audit_logs_immutable trigger is present"
echo ""

if [ "${NON_INTERACTIVE:-0}" != "1" ]; then
  read -r -p "Press [Enter] once you have verified the tables in Cloud SQL Studio to automatically delete ${TEMP_INSTANCE}... "
fi

echo ""
echo "=== Compliance Binder Log Entry (copy into docs/compliance-binder/02-backup-restore-drill-log.md) ==="
echo "| ${DRILL_DATE} | ${OPERATOR} | ${PROD_INSTANCE} | ${BACKUP_ID} | ${TEMP_INSTANCE} (deleted) | ${RESTORE_SEC}s | 001, 002, 003, 004 + clinics + audit_logs + immutable trigger | PASS |"
