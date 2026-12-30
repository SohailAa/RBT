# EBA split release runbook

The two images serve the clinical web UI and shared API on one HTTPS origin. Cloud
Armor restricts the rehearsal origin to approved tester and runner IP ranges.
The native client uses the same versioned API. The project foundation can run
without Cloud SQL, Cloud Run services, Cloud Run jobs, federation, or a load
balancer. The flags that create those resources default to off.

## Prepare a synthetic environment

1. Use a distinct staging Google Cloud project, Terraform state bucket, approved
   clinical staging hostname, budget and DNS records. Follow the
   [prelaunch bootstrap](../infra/terraform/README.md) in the staging project.
2. Publish the reviewed API and web images to the environment’s Artifact Registry
   by immutable digest. Pin the official proxy digest. For a scheduled rehearsal
   apply `deploy_database=true` and `prepare_split_migration=true` through a
   reviewed Terraform plan. Create a database migration owner and an independent,
   non-admin runtime login. The migration role owns the EBA schema and tables.
3. Add the migration owner’s secret version to
   `<name>-migration-database-url` in Secret Manager. The URL uses the job proxy
   on `127.0.0.1:5432`. Set `migration_secret_version` to the numeric version and
   `migration_role` to the runtime login. Add the separate runtime login and the
   other API secret versions to the four existing runtime secret containers.
4. Apply the job configuration with the initial API image digest while
   `deploy_revision=false`. Execute it and verify completion before deploying the
   API. The job stops its proxy process on exit and grants the runtime role DML
   privileges and append-only audit access.
5. Apply the reviewed service plan with `deploy_revision=true`,
   `deploy_split_web=true`, `app_image`, `web_image`, `proxy_image`,
   `super_admin_email` and the numeric runtime secret versions. Set
   `deploy_edge=true` after startup passes. Point DNS at the Terraform output and
   wait for the certificate. Verify the exact `/api` path and descendants, the
   legacy story denial, the clinical browser cookie workflow and the public
   ingress restrictions. Keep `enable_native=false` until the synthetic field
   pilot is approved.

## Configure GitHub releases

Protect `main` and `production` with reviewed pull requests and the workflow checks.
Create GitHub environments named `staging` and `production`. Restrict each
environment to its intended branch and require appropriate production reviewers.

In each environment’s Terraform variables, set `github_repository` to
`SohailAa/RBT`, `github_repository_id` to GitHub's numeric repository ID, and
`github_release_environment` to the matching environment. The provider validates
the repository ID, Git ref, GitHub environment and release workflow. The release
principal scopes access to the environment registry, Cloud Run services, migration
job and the identities those workloads use. Runtime credentials live in Secret
Manager.

Set these variables separately in each GitHub environment.

| Variable | Value |
| --- | --- |
| `EBA_PROJECT`, `EBA_REGION` | Environment GCP project and Cloud Run region |
| `EBA_API_SERVICE`, `EBA_WEB_SERVICE`, `EBA_MIGRATION_JOB` | Terraform output names |
| `EBA_RELEASE_REPOSITORY` | `artifact_repository` output |
| `EBA_WORKLOAD_IDENTITY_PROVIDER`, `EBA_RELEASE_SERVICE_ACCOUNT` | Terraform federation outputs |
| `EBA_EDGE_URL` | Reachable HTTPS hostname without a path or trailing slash |
| `EBA_PROXY_IMAGE` | Reviewed official proxy image digest used for staging builds |

Use a release runner with a fixed egress address allowed by the restricted edge.
Set `EBA_RELEASE_RUNNER` at repository level to the matching trusted runner label
if the default runner cannot reach the edge. Turn on repository variables
`EBA_STAGING_DEPLOY_ENABLED` and `EBA_PRODUCTION_DEPLOY_ENABLED` separately
after their environments are ready. An environment starts with one known-good
serving revision per service. Keep deployments disabled until a synthetic rollout
and rollback have been observed.

A push to `main` runs verification, builds or reuses content-addressed images,
runs the migration when the API digest changes, promotes the API before the web,
and checks the edge after each promotion. The release step checks candidate
readiness through Cloud Run because direct URLs are disabled. The edge health
checks run after traffic moves. Failure restores the prior traffic targets.
Database changes must be backward compatible because traffic rollback does not
roll back the database schema.

Promote a staging-tested result by copying its exact immutable artifacts into the
approved production registry and committing a reviewed `release/production.json`
on the protected `production` branch. The file has `api_image` and `web_image`
fields with the full production references pinned by digest. Retain the staging
release commit and exact digests as evidence for the review. The production
workflow verifies those references and deploys without rebuilding images.

Cloud Run revisions and traffic move during routine releases. Before applying
Terraform to an existing deployment, use the currently approved digests and
review the plan for revision and traffic changes. Cloud Run startup checks,
GitHub federation, DNS, patient-data access, and rollback still require a live
synthetic rehearsal.

## Build the mobile pilot

Link the Expo workspace to the clinic’s EAS project. Set `EBA_EAS_PROJECT_ID`,
`EBA_EAS_OWNER` and `EBA_MOBILE_API_URL` on the protected GitHub `mobile-pilot`
environment. Add the CI-only `EXPO_TOKEN` secret. Match the EAS `preview`
environment’s `EXPO_PUBLIC_EBA_API_URL` to the same synthetic hostname and configure
signing credentials and approved iOS test devices in EAS. Restrict who can publish
`mobile-v*` tags. Enable `EBA_MOBILE_BUILDS_ENABLED` only after reviewing build
costs and distribution access. An approved tag builds signed internal artifacts
after CI. Store submissions and expanding the pilot require separate approval.
