# EBA on-demand Google Cloud infrastructure

Terraform manages the network, private PostgreSQL, Artifact Registry, build and runtime identities, Secret Manager containers, Cloud Run, and the HTTPS edge. Start with the foundation. Stage the application next, then attach the edge with access limited to tester IP ranges. See the [production system design](../../docs/PRODUCTION_SYSTEM_DESIGN.md) for the launch gates and operating model.

Cloud Run scales to zero by default. Cloud SQL, backup storage, the load balancer, Cloud Armor, and other provisioned services can still incur charges while there are no users. A zonal database is available for synthetic rehearsal. Terraform requires a regional database before the edge can be opened to general traffic. The optional project budget sends threshold notifications and does not stop spending.

## Choose and inventory the project

Use a dedicated project under the organization responsible for the clinical service. Confirm the target project, billing owner, folder, domain, and permissions with Azim. Review the Google Cloud BAA and the clinical launch requirements before any real patient data enters the service.

If the separate project already exists, use it as the target and create or designate a restricted, versioned GCS bucket for Terraform state. In an existing Azim-managed project, list the relevant Cloud Run services, Cloud SQL instances, networks, and Artifact Registry repositories first. Import only the resources that belong to the new project and match the planned configuration. Keep the existing project's services, database, and state separate. DNS delegation can be managed by the current domain owner.

If EBA needs a new project and the organization has approved its billing, use the [bootstrap configuration](bootstrap/main.tf). An authorized operator needs create-project permissions on the chosen folder and permission to link the billing account. Set `project_id`, `folder_id`, and `billing_account_id` as Terraform inputs. Review every plan before applying it. Keep the bootstrap state restricted and backed up. Use the output state bucket for the main stack.

## Stage 1. Apply the foundation

From the repository root, authenticate with an authorized identity and ensure Application Default Credentials are available to Terraform. Use short-lived credentials and keep passwords, tokens, and key files out of the repository and chat. Omit budget variables until the billing owner approves a USD budget amount. The optional budget requires billing budget permissions and uses the billing account's default notification configuration.

Copy `rehearsal.tfvars.example` to `rehearsal.tfvars` and fill in the approved project and hostname. Keep the revision and edge disabled.

```bash
terraform -chdir=infra/terraform init -backend-config="bucket=YOUR_STATE_BUCKET" -backend-config="prefix=eba/clinical"
terraform -chdir=infra/terraform plan -var-file=rehearsal.tfvars -out=clinical.tfplan
terraform -chdir=infra/terraform apply clinical.tfplan
```

The foundation creates billable resources, including PostgreSQL. Confirm the plan shows the dedicated project ID. Never apply an unexpected deletion or replacement. If Azim has a resource to retain, import it into the correct Terraform state and review the resulting plan before applying. Import does not move resources between GCP projects.

## Stage 2. Prepare the image and secrets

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
