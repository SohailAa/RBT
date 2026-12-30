variable "github_repository" {
  type    = string
  default = ""
}

variable "github_repository_id" {
  type    = string
  default = ""
  validation {
    condition     = var.github_repository_id == "" || can(regex("^[0-9]+$", var.github_repository_id))
    error_message = "Supply GitHub's numeric repository ID."
  }
}

variable "github_release_environment" {
  type    = string
  default = ""
  validation {
    condition     = contains(["", "staging", "production"], var.github_release_environment)
    error_message = "Use staging or production."
  }
}

locals {
  github_release = var.github_repository_id != "" && var.github_repository != "" && var.github_release_environment != ""
  github_ref     = var.github_release_environment == "production" ? "refs/heads/production" : "refs/heads/main"
}

resource "google_project_service" "federation" {
  for_each           = local.github_release ? toset(["iamcredentials.googleapis.com", "sts.googleapis.com"]) : toset([])
  service            = each.key
  disable_on_destroy = false
}

resource "google_iam_workload_identity_pool" "github" {
  count                     = local.github_release ? 1 : 0
  workload_identity_pool_id = "eba-github"
  display_name              = "EBA GitHub Actions"
  depends_on                = [google_project_service.federation, google_project_service.enabled]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count                              = local.github_release ? 1 : 0
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  attribute_mapping = {
    "google.subject"          = "assertion.sub"
    "attribute.repository_id" = "assertion.repository_id"
  }
  attribute_condition = join(" && ", [
    "assertion.repository_id == '${var.github_repository_id}'",
    "assertion.ref == '${local.github_ref}'",
    "assertion.environment == '${var.github_release_environment}'",
    "assertion.workflow_ref == '${var.github_repository}/.github/workflows/release.yml@${local.github_ref}'"
  ])
  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account" "github" {
  count        = local.github_release ? 1 : 0
  account_id   = "eba-github-release"
  display_name = "EBA GitHub release"
  depends_on   = [google_project_service.enabled]
}

resource "google_service_account_iam_member" "github_oidc" {
  count              = local.github_release ? 1 : 0
  service_account_id = google_service_account.github[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository_id/${var.github_repository_id}"
}

resource "google_artifact_registry_repository_iam_member" "github" {
  count      = local.github_release ? 1 : 0
  location   = var.region
  repository = google_artifact_registry_repository.app.name
  role       = var.github_release_environment == "staging" ? "roles/artifactregistry.writer" : "roles/artifactregistry.reader"
  member     = "serviceAccount:${google_service_account.github[0].email}"
}

resource "google_cloud_run_v2_service_iam_member" "github_release" {
  for_each = local.github_release && local.split_enabled ? {
    api = google_cloud_run_v2_service.clinical[0].name
    web = google_cloud_run_v2_service.web[0].name
  } : {}
  name     = each.value
  location = var.region
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.github[0].email}"
}

resource "google_cloud_run_v2_job_iam_member" "github_release" {
  count    = local.github_release && local.migration_enabled ? 1 : 0
  name     = google_cloud_run_v2_job.migration[0].name
  location = var.region
  role     = "roles/run.developer"
  member   = "serviceAccount:${google_service_account.github[0].email}"
}

resource "google_service_account_iam_member" "github_act_as" {
  for_each = local.github_release ? merge(
    local.split_enabled ? { api = google_service_account.runtime.name, web = google_service_account.web[0].name } : {},
    local.migration_enabled ? { migration = google_service_account.migration[0].name } : {}
  ) : {}
  service_account_id = each.value
  role               = "roles/iam.serviceAccountUser"
  member             = "serviceAccount:${google_service_account.github[0].email}"
}

output "github_workload_identity_provider" {
  value = try(google_iam_workload_identity_pool_provider.github[0].name, null)
}

output "github_release_service_account" {
  value = try(google_service_account.github[0].email, null)
}
