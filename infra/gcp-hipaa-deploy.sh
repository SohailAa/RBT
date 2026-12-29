#!/usr/bin/env bash
# ==============================================================================
# Effective Behavioral Approach (EBA) — HIPAA Production Deployment Script (GCP)
# Provisions Google Cloud Run + Cloud SQL PostgreSQL 16 (Private VPC + PITR)
# + Google Secret Manager under your signed Google Cloud HIPAA BAA ($0 extra).
#
# Prerequisites:
#   1. Execute Google Cloud HIPAA BAA in GCP Console (Organization / Compliance)
#   2. Configure Private Services Access on your VPC for Cloud SQL private IP:
#      https://cloud.google.com/sql/docs/postgres/configure-private-ip
#   3. Install gcloud CLI and authenticate: `gcloud auth login`
#   4. Export required environment variables before running:
#        export GCP_PROJECT_ID="your-hipaa-project-id"
#        export GCP_REGION="us-central1"
#        export VPC_NETWORK="default"
#        export CLOUD_SQL_TIER="db-g1-small"        # ~$25-32/mo (or db-f1-micro ~$12-18/mo)
#        export CLOUD_RUN_MIN_INSTANCES="0"         # 0 = scale-to-zero (~$0-2/mo), 1 = warm (~$15-20/mo)
#        export APP_BASE_URL="https://app.yourbrand.com"
#        export SUPER_ADMIN_EMAIL="founder@yourbrand.com"
#        export SUPER_ADMIN_PASSWORD="Your-Strong-16+Char-Password!"
# ==============================================================================
set -euo pipefail

PROJECT_ID="${GCP_PROJECT_ID:?Set GCP_PROJECT_ID before running}"
REGION="${GCP_REGION:-us-central1}"
VPC_NETWORK="${VPC_NETWORK:-default}"
SERVICE_NAME="${CLOUD_RUN_SERVICE:-eba-clinical-prod}"
SQL_INSTANCE="${CLOUD_SQL_INSTANCE:-eba-pg-prod}"
SQL_TIER="${CLOUD_SQL_TIER:-db-g1-small}"
MIN_INSTANCES="${CLOUD_RUN_MIN_INSTANCES:-1}"
MAX_INSTANCES="${CLOUD_RUN_MAX_INSTANCES:-10}"
DB_NAME="${CLOUD_SQL_DB:-eba_clinical}"
DB_USER="${CLOUD_SQL_USER:-eba_app}"
APP_URL="${APP_BASE_URL:?Set APP_BASE_URL (e.g. https://app.yourbrand.com)}"
SA_EMAIL="${SUPER_ADMIN_EMAIL:?Set SUPER_ADMIN_EMAIL}"
SA_PASS="${SUPER_ADMIN_PASSWORD:?Set SUPER_ADMIN_PASSWORD (12+ chars, upper/lower/num/sym)}"
ROTATE_SECRETS="${ROTATE_SECRETS:-0}"
ROTATE_MFA_KEY="${ROTATE_MFA_KEY:-0}"

# Validate SUPER_ADMIN_PASSWORD strength before provisioning any cloud resources
node -e "
  const MFA = require('./lib/mfa');
  const res = MFA.validatePasswordStrength(process.env.SUPER_ADMIN_PASSWORD || '', true);
  if (!res.ok) { console.error('ERROR: SUPER_ADMIN_PASSWORD rejected:', res.error); process.exit(1); }
" || exit 1

echo "=== [1/7] Configuring GCP project & enabling HIPAA-covered APIs ==="
gcloud config set project "${PROJECT_ID}"
gcloud services enable \
  run.googleapis.com \
  sqladmin.googleapis.com \
  secretmanager.googleapis.com \
  artifactregistry.googleapis.com \
  cloudbuild.googleapis.com \
  servicenetworking.googleapis.com \
  vpcaccess.googleapis.com \
  logging.googleapis.com

echo "=== [2/7] Creating dedicated least-privilege Cloud Run service account ==="
RUNTIME_SA="eba-cloudrun-sa@${PROJECT_ID}.iam.gserviceaccount.com"
gcloud iam service-accounts describe "${RUNTIME_SA}" >/dev/null 2>&1 || \
  gcloud iam service-accounts create eba-cloudrun-sa --display-name="EBA Clinical Cloud Run Runtime"

gcloud projects add-iam-policy-binding "${PROJECT_ID}" \
  --member="serviceAccount:${RUNTIME_SA}" --role="roles/cloudsql.client" >/dev/null

echo "=== [3/7] Provisioning Cloud SQL PostgreSQL 16 (Private VPC + Encrypted + Daily Backups + PITR) ==="
CREATED_SQL_INSTANCE=0
DB_PASS=""
if ! gcloud sql instances describe "${SQL_INSTANCE}" >/dev/null 2>&1; then
  if ! gcloud services vpc-peerings list --network="${VPC_NETWORK}" --format="value(network)" 2>/dev/null | grep -q .; then
    echo "ERROR: Private Services Access is not configured on VPC network '${VPC_NETWORK}'." >&2
    echo "Fix in GCP Console: VPC network -> ${VPC_NETWORK} -> Private service connection -> Allocate IP range -> Create connection (servicenetworking.googleapis.com)." >&2
    echo "Or run via gcloud:" >&2
    echo "  gcloud compute addresses create google-managed-services-${VPC_NETWORK} --global --purpose=VPC_PEERING --prefix-length=16 --network=${VPC_NETWORK}" >&2
    echo "  gcloud services vpc-peerings connect --service=servicenetworking.googleapis.com --ranges=google-managed-services-${VPC_NETWORK} --network=${VPC_NETWORK}" >&2
    exit 1
  fi
  DB_PASS="$(openssl rand -hex 24)"
  gcloud sql instances create "${SQL_INSTANCE}" \
    --database-version=POSTGRES_16 \
    --tier="${SQL_TIER}" \
    --region="${REGION}" \
    --network="projects/${PROJECT_ID}/global/networks/${VPC_NETWORK}" \
    --no-assign-ip \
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
  CREATED_SQL_INSTANCE=1
else
  echo "Cloud SQL instance ${SQL_INSTANCE} already exists — preserving existing DB user credentials."
fi

CONNECTION_NAME="$(gcloud sql instances describe "${SQL_INSTANCE}" --format='value(connectionName)')"

echo "=== [4/7] Storing HIPAA secrets in Google Secret Manager (idempotent, per-secret least-privilege IAM) ==="
ensure_secret() {
  local name="$1"
  local val="$2"
  local allow_update="${3:-0}"
  if ! gcloud secrets describe "${name}" >/dev/null 2>&1; then
    printf "%s" "${val}" | gcloud secrets create "${name}" --data-file=- --replication-policy="automatic"
  elif [ "${allow_update}" = "1" ]; then
    printf "%s" "${val}" | gcloud secrets versions add "${name}" --data-file=-
  else
    echo "Secret ${name} already exists — preserving current version (set ROTATE_SECRETS=1 to rotate intentionally)."
  fi
  gcloud secrets add-iam-policy-binding "${name}" \
    --member="serviceAccount:${RUNTIME_SA}" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
}

# Only create SESSION_SECRET on first boot (or explicit ROTATE_SECRETS=1) so deploys never forcibly sign out clinicians
SESSION_SECRET_VAL="$(openssl rand -hex 32)"
ensure_secret "eba-session-secret" "${SESSION_SECRET_VAL}" "${ROTATE_SECRETS}"

# Dedicated persistent MFA encryption key (NEVER auto-rotated with ROTATE_SECRETS — rotating invalidates enrolled TOTP secrets!)
if [ "${ROTATE_MFA_KEY}" = "1" ]; then
  echo "WARNING: ROTATE_MFA_KEY=1 set. Existing encrypted TOTP secrets will require admin MFA reset for staff to re-enroll." >&2
fi
MFA_KEY_VAL="$(openssl rand -hex 32)"
ensure_secret "eba-mfa-encryption-key" "${MFA_KEY_VAL}" "${ROTATE_MFA_KEY}"

# Only write DATABASE_URL when SQL instance was newly created (or if secret doesn't exist yet)
if [ "${CREATED_SQL_INSTANCE}" = "1" ]; then
  DATABASE_URL_VAL="postgresql://${DB_USER}:${DB_PASS}@localhost/${DB_NAME}?host=/cloudsql/${CONNECTION_NAME}"
  ensure_secret "eba-database-url" "${DATABASE_URL_VAL}" "1"
elif ! gcloud secrets describe "eba-database-url" >/dev/null 2>&1; then
  echo "ERROR: Cloud SQL instance exists but secret 'eba-database-url' does not. Create it manually or set DB password before deploying." >&2
  exit 1
else
  gcloud secrets add-iam-policy-binding "eba-database-url" \
    --member="serviceAccount:${RUNTIME_SA}" \
    --role="roles/secretmanager.secretAccessor" >/dev/null
  echo "Secret eba-database-url already exists — preserving active database connection string."
fi

ensure_secret "eba-super-admin-password" "${SA_PASS}" "${ROTATE_SECRETS}"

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
  --min-instances="${MIN_INSTANCES}" \
  --max-instances="${MAX_INSTANCES}" \
  --concurrency=8 \
  --cpu=1 \
  --memory=512Mi \
  --set-env-vars="NODE_ENV=production,EBA_PRODUCTION_MODE=1,TRUST_PROXY=1,HIPAA_IDLE_TIMEOUT_MIN=15,APP_BASE_URL=${APP_URL},EBA_SUPER_ADMIN_EMAIL=${SA_EMAIL},EBA_DISABLE_NETWORK_FIREBASE=1" \
  --set-secrets="SESSION_SECRET=eba-session-secret:latest,EBA_MFA_ENCRYPTION_KEY=eba-mfa-encryption-key:latest,DATABASE_URL=eba-database-url:latest,EBA_SUPER_ADMIN_PASSWORD=eba-super-admin-password:latest"

echo "=== [7/7] Verifying live /api/health endpoint ==="
SERVICE_URL="$(gcloud run services describe "${SERVICE_NAME}" --region="${REGION}" --format='value(status.url)')"
curl -fsS "${SERVICE_URL}/api/health"
echo ""
echo "Deployment complete! Map your custom domain (${APP_URL}) to ${SERVICE_NAME} in Cloud Run -> Domain Mappings."
echo "Next step: Run the HIPAA pre-flight verifier before entering real patient PHI:"
echo "  node scripts/hipaa-preflight.js --url \"${APP_URL}\""
