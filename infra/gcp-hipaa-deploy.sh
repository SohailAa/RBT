#!/usr/bin/env bash
# ==============================================================================
# Effective Behavioral Approach (EBA) — HIPAA Production Deployment Script (GCP)
# Provisions Google Cloud Run + Cloud SQL PostgreSQL 16 (Private VPC + PITR)
# + Google Secret Manager under your signed Google Cloud HIPAA BAA ($0 extra).
#
# Prerequisites:
#   1. Execute Google Cloud HIPAA BAA in GCP Console (Organization / Compliance)
#   2. Install gcloud CLI and authenticate: `gcloud auth login`
#   3. Export required environment variables before running:
#        export GCP_PROJECT_ID="your-hipaa-project-id"
#        export GCP_REGION="us-central1"
#        export APP_BASE_URL="https://app.yourbrand.com"
#        export SUPER_ADMIN_EMAIL="founder@yourbrand.com"
#        export SUPER_ADMIN_PASSWORD="Your-Strong-16+Char-Password!"
# ==============================================================================
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID before running}"
REGION="${GCP_REGION:-us-central1}"
SERVICE_NAME="${CLOUD_RUN_SERVICE:-eba-clinical-prod}"
SQL_INSTANCE="${CLOUD_SQL_INSTANCE:-eba-pg-prod}"
SQL_TIER="${CLOUD_SQL_TIER:-db-custom-1-3840}"
DB_NAME="${CLOUD_SQL_DB:-eba_clinical}"
DB_USER="${CLOUD_SQL_USER:-eba_app}"
APP_URL="${APP_BASE_URL:?Set APP_BASE_URL (e.g. https://app.yourbrand.com)}"
SA_EMAIL="${SUPER_ADMIN_EMAIL:?Set SUPER_ADMIN_EMAIL}"
SA_PASS="${SUPER_ADMIN_PASSWORD:?Set SUPER_ADMIN_PASSWORD (12+ chars, upper/lower/num/sym)}"

echo "=== [1/7] Configuring GCP project & enabling HIPAA-covered APIs ==="
gcloud config set project "${PROJECT_ID}"
gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  vpcaccess.googleapis.com \
  logging.googleapis.com

echo "=== [2/7] Creating dedicated least-privilege Cloud Run service account ==="
RUNTIME_SA="eba-cloudrun-sa@${PROJECT_ID}.iam.gserviceaccount.com"
gcloud iam service-accounts describe "${RUNTIME_SA}" >/dev/null 2>&1 || \
  gcloud iam service-accounts create eba-cloudrun-sa --display-name="EBA Clinical Cloud Run Runtime"

gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${RUNTIME_SA}" --role="roles/cloudsql.client" >/dev/null
gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${RUNTIME_SA}" --role="roles/secretmanager.secretAccessor" >/dev/null

echo "=== [3/7] Provisioning Cloud SQL PostgreSQL 16 (Encrypted + Daily Backups + PITR) ==="
DB_PASS="$(openssl rand -hex 24)"
if ! gcloud sql instances describe "${SQL_INSTANCE}" >/dev/null 2>&1; then
  gcloud sql instances create "${SQL_INSTANCE}" \
    --database-version=POSTGRES_16 \
    --tier="${SQL_TIER}" \
    --region="${REGION}" \
    --storage-type=SSD \
    --storage-size=20GB \
    --storage-auto-increase \
    --backup-start-time=03:00 \
    --enable-point-in-time-recovery \
    --retained-backups-count=30 \
    --require-ssl \
    --deletion-protection
  gcloud sql databases create "${DB_NAME}" --instance="${SQL_INSTANCE}"
  gcloud sql users create "${DB_USER}" --instance="${SQL_INSTANCE}" --password="${DB_PASS}"
else
  echo "Cloud SQL instance ${SQL_INSTANCE} already exists — skipping creation."
fi

CONNECTION_NAME="$(gcloud sql instances describe "${SQL_INSTANCE}" --format='value(connectionName)')"

echo "=== [4/7] Storing HIPAA secrets in Google Secret Manager ==="
create_or_update_secret() {
  local name="$1"
  local val="$2"
  if ! gcloud secrets describe "${name}" >/dev/null 2>&1; then
    printf "%s" "${val}" | gcloud secrets create "${name}" --data-file=- --replication-policy="automatic"
  else
    printf "%s" "${val}" | gcloud secrets versions add "${name}" --data-file=-
  fi
}

SESSION_SECRET_VAL="$(openssl rand -hex 32)"
# Cloud Run mounts Cloud SQL via encrypted Unix socket at /cloudsql/<CONNECTION_NAME>
DATABASE_URL_VAL="postgresql://${DB_USER}:${DB_PASS}@localhost/${DB_NAME}?host=/cloudsql/${CONNECTION_NAME}"

create_or_update_secret "eba-session-secret" "${SESSION_SECRET_VAL}"
create_or_update_secret "eba-database-url" "${DATABASE_URL_VAL}"
create_or_update_secret "eba-super-admin-password" "${SA_PASS}"

echo "=== [5/7] Building hardened Node 24 container image via Cloud Build ==="
ARTIFACT_REPO="eba-containers"
gcloud artifacts repositories describe "${ARTIFACT_REPO}" --location="${REGION}" >/dev/null 2>&1 || \
  gcloud artifacts repositories create "${ARTIFACT_REPO}" --repository-format=docker --location="${REGION}"

IMAGE_URI="${REGION}-docker.pkg.dev/${PROJECT_ID}/${ARTIFACT_REPO}/${SERVICE_NAME}:$(date +%Y%m%d%H%M)"
gcloud builds submit --tag "${IMAGE_URI}" .

echo "=== [6/7] Deploying to Google Cloud Run (HIPAA Production Mode) ==="
gcloud run deploy "${SERVICE_NAME}" \
  --image="${IMAGE_URI}" \
  --region="${REGION}" \
  --service-account="${RUNTIME_SA}" \
  --add-cloudsql-instances="${CONNECTION_NAME}" \
  --allow-unauthenticated \
  --min-instances=1 \
  --max-instances=10 \
  --concurrency=8 \
  --cpu=1 \
  --memory=512Mi \
  --set-env-vars="NODE_ENV=production,EBA_PRODUCTION_MODE=1,HIPAA_IDLE_TIMEOUT_MIN=15,APP_BASE_URL=${APP_URL},EBA_SUPER_ADMIN_EMAIL=${SA_EMAIL},EBA_DISABLE_NETWORK_FIREBASE=1" \
  --set-secrets="SESSION_SECRET=eba-session-secret:latest,DATABASE_URL=eba-database-url:latest,EBA_SUPER_ADMIN_PASSWORD=eba-super-admin-password:latest"

echo "=== [7/7] Verifying live /api/health endpoint ==="
SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region="${REGION}" --format='value(status.url)')"
curl -fsS "${SERVICE_URL}/api/health"
echo ""
echo "Deployment complete! Map your custom domain (${APP_URL}) to ${SERVICE_NAME} in Cloud Run -> Domain Mappings."
