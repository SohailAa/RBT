#!/usr/bin/env bash
# Prepare reviewed Terraform plans in local per-project directories.
set -euo pipefail
umask 077

usage() {
  cat >&2 <<'USAGE'
Usage:
  bash infra/terraform/setup-prelaunch.sh bootstrap-plan PROJECT_ID [BILLING_ACCOUNT_ID]
  bash infra/terraform/setup-prelaunch.sh bootstrap-apply PROJECT_ID
  bash infra/terraform/setup-prelaunch.sh foundation-plan PROJECT_ID
  bash infra/terraform/setup-prelaunch.sh foundation-apply PROJECT_ID

Optional for bootstrap: EBA_GCP_FOLDER_ID or EBA_GCP_ORGANIZATION_ID.
Optional for foundation: EBA_GCP_REGION and EBA_CLINICAL_HOSTNAME.
Set EBA_SETUP_STATE_DIR to choose where the local bootstrap state and plans are stored.
USAGE
  exit 2
}

[[ $# -ge 2 && $# -le 3 ]] || usage
action="$1"
project="$2"
billing="${3:-}"
[[ "$project" =~ ^[a-z][a-z0-9-]{4,28}[a-z0-9]$ ]] || usage
case "$action" in
  bootstrap-plan) ;;
  bootstrap-apply|foundation-plan|foundation-apply) [[ $# -eq 2 ]] || usage ;;
  *) usage ;;
esac

tf_root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
setup_root="${EBA_SETUP_STATE_DIR:-${XDG_STATE_HOME:-$HOME/.local/state}/eba-gcp}"
mkdir -p "$setup_root/$project"
project_dir="$(cd "$setup_root/$project" && pwd)"
bootstrap_plan="$project_dir/bootstrap.tfplan"
foundation_plan="$project_dir/foundation.tfplan"
bootstrap_state="$project_dir/bootstrap.tfstate"

bootstrap() {
  TF_DATA_DIR="$project_dir/bootstrap-data" terraform -chdir="$tf_root/bootstrap" "$@"
}

foundation() {
  TF_DATA_DIR="$project_dir/foundation-data" terraform -chdir="$tf_root" "$@"
}

init_bootstrap() {
  bootstrap init -input=false -backend-config="path=$bootstrap_state"
}

require_plan() {
  if [[ ! -f "$1" ]]; then
    printf 'Create and review the Terraform plan before applying: %s\n' "$1" >&2
    exit 1
  fi
}

case "$action" in
  bootstrap-plan)
    args=(-var="project_id=$project")
    if [[ -n "$billing" ]]; then args+=(-var="billing_account_id=$billing"); fi
    if [[ -n "${EBA_GCP_FOLDER_ID:-}" ]]; then args+=(-var="folder_id=$EBA_GCP_FOLDER_ID"); fi
    if [[ -n "${EBA_GCP_ORGANIZATION_ID:-}" ]]; then args+=(-var="organization_id=$EBA_GCP_ORGANIZATION_ID"); fi
    init_bootstrap
    bootstrap plan -input=false -out="$bootstrap_plan" "${args[@]}"
    ;;
  bootstrap-apply)
    require_plan "$bootstrap_plan"
    bootstrap apply -input=false "$bootstrap_plan"
    ;;
  foundation-plan)
    init_bootstrap
    if ! bucket="$(bootstrap output -raw state_bucket)" || [[ -z "$bucket" ]]; then
      echo "Apply the billed bootstrap plan to create the state bucket before planning the foundation." >&2
      exit 1
    fi
    foundation init -input=false -backend-config="bucket=$bucket" -backend-config="prefix=eba/clinical"
    foundation plan -input=false -out="$foundation_plan" \
      -var="project_id=$project" \
      -var="region=${EBA_GCP_REGION:-us-central1}" \
      -var="clinical_hostname=${EBA_CLINICAL_HOSTNAME:-app.example.invalid}" \
      -var=deploy_database=false -var=deploy_revision=false \
      -var=deploy_edge=false -var=allow_public_traffic=false
    ;;
  foundation-apply)
    require_plan "$foundation_plan"
    foundation apply -input=false "$foundation_plan"
    ;;
esac
