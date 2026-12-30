mock_provider "google" {}

variables {
  project_id        = "eba-release-test"
  clinical_hostname = "staging.example.com"
}

run "prelaunch_has_no_paid_workloads_or_federation" {
  command = plan
  assert {
    condition = (
      length(google_cloud_run_v2_job.migration) == 0 &&
      length(google_cloud_run_v2_service.web) == 0 &&
      length(google_cloud_run_v2_service.clinical) == 0 &&
      length(google_iam_workload_identity_pool.github) == 0 &&
      length(google_compute_backend_service.web) == 0 &&
      length(google_sql_database_instance.clinical) == 0
    )
    error_message = "Prelaunch must leave the database, services, release identity, job and public edge disabled."
  }
}

run "prepare_migration_before_api" {
  command = plan
  variables {
    deploy_database         = true
    prepare_split_migration = true
  }
  assert {
    condition = (
      length(google_secret_manager_secret.migration_url) == 1 &&
      length(google_cloud_run_v2_job.migration) == 0 &&
      length(google_cloud_run_v2_service.clinical) == 0
    )
    error_message = "The migration secret must be creatable before a secret version, job or API exists."
  }
}

run "split_when_authorized" {
  command = plan
  variables {
    deploy_database            = true
    deploy_revision            = true
    deploy_split_web           = true
    deploy_edge                = true
    migration_secret_version   = "1"
    rehearsal_source_ranges    = ["192.0.2.0/24"]
    github_repository          = "example/eba"
    github_repository_id       = "123456"
    github_release_environment = "staging"
    app_image                  = "us-central1-docker.pkg.dev/eba-release-test/eba-clinical/api@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    web_image                  = "us-central1-docker.pkg.dev/eba-release-test/eba-clinical/web@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    proxy_image                = "gcr.io/cloud-sql-connectors/cloud-sql-proxy@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    super_admin_email          = "admin@example.com"
    secret_versions = {
      DATABASE_URL             = "1"
      EBA_MFA_ENCRYPTION_KEY   = "1"
      EBA_SUPER_ADMIN_PASSWORD = "1"
      SESSION_SECRET           = "1"
    }
  }

  assert {
    condition = (
      google_cloud_run_v2_service.web[0].default_uri_disabled &&
      google_cloud_run_v2_service.clinical[0].default_uri_disabled &&
      length(google_cloud_run_v2_job.migration) == 1 &&
      length(google_compute_backend_service.web) == 1 &&
      length(google_compute_url_map.clinical[0].path_matcher[0].route_rules) == 2
    )
    error_message = "Use a private migration job and separate web/API backends behind the same edge."
  }

  assert {
    condition = (
      strcontains(google_iam_workload_identity_pool_provider.github[0].attribute_condition, "refs/heads/main") &&
      strcontains(google_iam_workload_identity_pool_provider.github[0].attribute_condition, "123456") &&
      strcontains(google_iam_workload_identity_pool_provider.github[0].attribute_condition, "assertion.environment == 'staging'")
    )
    error_message = "A GitHub token must match the intended repository, staging environment and branch."
  }
}
