# EBA on-demand Google Cloud infrastructure

Terraform manages the network, private PostgreSQL, Artifact Registry, build and runtime identities, Secret Manager containers, Cloud Run, and the HTTPS edge. Start with the foundation. Stage the application next, then attach the edge with access limited to tester IP ranges. See the [production system design](../../docs/PRODUCTION_SYSTEM_DESIGN.md) for the launch gates and operating model.

With the default prelaunch settings, Terraform creates the foundation without a Cloud SQL instance, Cloud Run revision, or public HTTPS load balancer. Cloud Run scales to zero when later enabled with the default minimum. Standard Cloud SQL and provisioned load-balancer rules have idle costs. The optional project budget sends threshold notifications and does not stop spending. [Cloud Run billing](https://docs.cloud.google.com/run/docs/configuring/billing-settings) · [Cloud SQL pricing](https://cloud.google.com/sql/pricing) · [Load balancing pricing](https://cloud.google.com/vpc/network-pricing)

For independent web/API deployments and GitHub releases, follow the [split release runbook](../../docs/SPLIT_DELIVERY_RUNBOOK.md).

## Bootstrap a separate project

Use one project and Terraform state per account and environment. An owner can follow the same sequence from a clean checkout under their own authorized Google login. The bootstrap accepts a folder or organization ID when the owner has one. Leave both unset for the account's default placement. Confirm the owning organization and applicable BAA before approving any use of real patient data.

For a local operator, keep EBA credentials separate from other Google Cloud work:

```bash
export CLOUDSDK_CONFIG="$HOME/.config/eba-gcloud"
gcloud auth login --update-adc
export GOOGLE_APPLICATION_CREDENTIALS="$CLOUDSDK_CONFIG/application_default_credentials.json"
```

Complete Google's browser sign-in with the account that should own or manage the project. If there is no active billing account, an account owner can create one through Google Cloud Billing. Payment information and terms acceptance belong in Google's workflow.

Set a globally unique project ID. If an approved folder or organization is required, set one of `EBA_GCP_FOLDER_ID` and `EBA_GCP_ORGANIZATION_ID` before planning. Project creation requires permission in the selected parent. An owner may create the project first and link billing later. The bootstrap keeps Google’s default network behavior so Terraform can create an unbilled project without enabling Compute Engine to remove a network. Clinical services use the separately declared clinical VPC.

```bash
export EBA_PROJECT_ID='your-unique-eba-project'
bash infra/terraform/setup-prelaunch.sh bootstrap-plan "$EBA_PROJECT_ID"
# Review the saved plan. It should create only the new project.
bash infra/terraform/setup-prelaunch.sh bootstrap-apply "$EBA_PROJECT_ID"
```

When the owner approves a billing account, run the same bootstrap with that account. This links billing and creates a protected, versioned Cloud Storage bucket for foundation state.

```bash
export EBA_BILLING_ACCOUNT_ID='XXXXXX-XXXXXX-XXXXXX'
bash infra/terraform/setup-prelaunch.sh bootstrap-plan "$EBA_PROJECT_ID" "$EBA_BILLING_ACCOUNT_ID"
# Review the plan before applying the billing and bucket changes.
bash infra/terraform/setup-prelaunch.sh bootstrap-apply "$EBA_PROJECT_ID"
```

The helper keeps plans and bootstrap state in a private per-project directory under `${XDG_STATE_HOME:-$HOME/.local/state}/eba-gcp/`. Set `EBA_SETUP_STATE_DIR` to use an approved alternate location. Back up the local bootstrap state securely. For an existing setup, retain its state, or use a reviewed Terraform import and migration. Starting fresh against an existing project or switching an already-managed project to a blank state can cause conflicting ownership.

## Stage 1. Apply the foundation

From the repo root, plan the foundation after the billed bootstrap succeeds:

```bash
# Optional: export EBA_GCP_REGION='us-central1'
# Optional: export EBA_CLINICAL_HOSTNAME='app.yourbrand.com'
bash infra/terraform/setup-prelaunch.sh foundation-plan "$EBA_PROJECT_ID"
# Verify the target project and that the plan has no database, app service, or public forwarding rule.
bash infra/terraform/setup-prelaunch.sh foundation-apply "$EBA_PROJECT_ID"
```

The helper sets `deploy_database`, `deploy_revision`, `deploy_edge`, and `allow_public_traffic` to false. Without a chosen hostname it uses an unused example hostname. State, uploaded artifacts, retained logs, and added secret versions can still generate small usage or storage charges. Use local fixtures and synthetic CI while there are no users.

For direct Terraform commands, use the state bucket output from bootstrap and the same backend prefix, `eba/clinical`. If you used the helper, export `TF_DATA_DIR` to the project's `foundation-data` directory for the foundation commands below. Keep `TF_DATA_DIR` and the backend isolated per project. Copy `rehearsal.tfvars.example` to an ignored local variable file and replace its project and hostname. When managing infrastructure for two accounts, use distinct state and credentials even if both deploy from the same Git commit.

If an existing state already manages a database, keep `deploy_database = true` in its existing variables and use the normal Terraform workflow. The state moves to indexed addresses in place and deletion protection remains enabled. Import only matching resources in the target project. An import does not move resources across projects.

## Stage 2. Enable the rehearsal database and prepare the image

Set `deploy_database = true` for a scheduled synthetic rehearsal with an approved cost and end date. Review the plan before applying. Use a zonal instance for this temporary rehearsal if it meets the test goal. Keep the edge and application disabled until their respective stages. Standard Cloud SQL stopping is manual and leaves storage charges. Its Developer edition can pause automatically, but Google does not offer Terraform provisioning for that edition and it lacks private networking and backup and recovery. Use the standard private Terraform instance for representative clinical testing. [Cloud SQL start and stop](https://docs.cloud.google.com/sql/docs/postgres/start-stop-restart-instance) · [Cloud SQL Developer edition](https://docs.cloud.google.com/sql/docs/postgres/ai-assisted-coding-and-cloud-sql)

Build from the committed source tree so untracked databases and environment files stay off Cloud Build. The authorized submitter needs permission to start builds, impersonate the dedicated build service account, and upload to the source bucket. Terraform gives the build identity read access to this bucket, write access to Artifact Registry, and access to publish build logs.

```bash
source_dir="$(mktemp -d)"
git archive HEAD | tar -x -C "$source_dir"
repo="$(terraform -chdir=infra/terraform output -raw artifact_repository)"
build_sa="$(terraform -chdir=infra/terraform output -raw build_service_account)"
source_bucket="$(terraform -chdir=infra/terraform output -raw build_source_bucket)"
git_sha="$(git rev-parse --short=12 HEAD)"
image="$repo/app:$git_sha"

gcloud builds submit "$source_dir" --project=YOUR_PROJECT_ID \
  --config=infra/cloudbuild-clinical.yaml \
  --service-account="$build_sa" \
  --gcs-source-staging-dir="gs://$source_bucket/source" \
  --substitutions="_IMAGE=$image"

gcloud artifacts docker images describe "$image" --project=YOUR_PROJECT_ID \
  --format='value(image_summary.digest)'
```

Set `app_image` to the Artifact Registry image with the returned `@sha256:…` digest. Record the resolved digest of the approved official Cloud SQL Auth Proxy image and set `proxy_image` as a digest too. The registry has immutable tags, so reuse the reviewed digest when a commit already has an image.

For the synthetic rehearsal, create a database login that can bootstrap the empty database's schema. Create the four Secret Manager versions outside Terraform using an approved secure session. The database URL points at the proxy on loopback. Use a separate random value for each signing and encryption key and keep the MFA encryption key stable across signing-key rotations.

| Secret ID | Value |
|---|---|
| `eba-database-url` | `postgresql://<user>:<URL-encoded-password>@127.0.0.1:5432/eba_clinical` |
| `eba-session-secret` | Session signing secret |
| `eba-mfa-encryption-key` | Independent MFA wrapping key |
| `eba-super-admin-password` | Strong bootstrap credential stored in the approved password manager |

Put only the enabled version numbers and the authorized bootstrap email in `rehearsal.tfvars`. Do not put credential values, passwords, or the database URL in Terraform state or variable files.

## Stage 3. Deploy privately and add the rehearsal edge

1. Set `deploy_revision = true` and apply a reviewed plan. Observe the proxy and app startup checks. The default Cloud Run URL stays disabled.
2. Set `deploy_edge = true` and add approved tester egress CIDRs to `rehearsal_source_ranges`. Keep `allow_public_traffic = false`. The edge denies all traffic when the tester list is empty. Apply, then create a DNS A record for the address in the `clinical_dns_a_record` output. Wait for the managed certificate to become active.
3. Verify `/api/health`, sign in with synthetic accounts, confirm staff MFA and caregiver revocation, confirm direct Cloud Run access is blocked, and verify alert delivery. See the design acceptance checklist for the restore and clinical drills.
4. For changes to a running service, set `traffic_revision` to the known-good revision before applying a new image. After successful verification, update the input to the tested revision to promote it. Keep managed resources in Terraform so console or CLI edits do not drift from the approved plan.

## Stage 4. Clinical cutover

Before enabling general traffic or entering ePHI, complete the design's application and operational gates. These include a dedicated migration identity and restricted database runtime grants, trusted client IP attribution, an egress and logging review, a tested restore, and clinic sign-off. Set `sql_availability = "REGIONAL"` and verify failover configuration. Open the edge only after the pilot release is approved.

Terraform's mock tests validate the resource model without contacting a GCP project. A successful mock test does not verify IAM permissions, billing, DNS, regional capacity, or the live deployment.

```bash
terraform -chdir=infra/terraform fmt -check -recursive
terraform -chdir=infra/terraform validate
terraform -chdir=infra/terraform test
```
