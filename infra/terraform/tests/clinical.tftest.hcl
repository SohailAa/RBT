mock_provider "google" {}

variables {
  project_id        = "eba-terraform-test"
  clinical_hostname = "app.example.com"
}

run "foundation_defaults" {
  command = plan

  assert {
    condition = (
      length(google_sql_database_instance.clinical) == 0 &&
      length(google_cloud_run_v2_service.clinical) == 0 &&
      length(google_compute_global_forwarding_rule.clinical) == 0 &&
      length(google_compute_global_address.clinical) == 0
    )
    error_message = "The default foundation must not create the database, application service, or billable public edge."
  }
}

run "reject_revision_without_database" {
  command = plan

  variables {
    deploy_revision = true
  }

  expect_failures = [terraform_data.release_inputs]
}

run "restricted_rehearsal" {
  command = plan

  variables {
    deploy_database         = true
    deploy_revision         = true
    deploy_edge             = true
    sql_availability        = "ZONAL"
    rehearsal_source_ranges = ["192.0.2.0/24"]
    app_image               = "us-central1-docker.pkg.dev/eba-terraform-test/eba-clinical/app@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    proxy_image             = "gcr.io/cloud-sql-connectors/cloud-sql-proxy@sha256:0000000000000000000000000000000000000000000000000000000000000000"
    super_admin_email       = "admin@example.com"
    secret_versions = {
      DATABASE_URL             = "1"
      EBA_MFA_ENCRYPTION_KEY   = "1"
      EBA_SUPER_ADMIN_PASSWORD = "1"
      SESSION_SECRET           = "1"
    }
  }

  assert {
    condition = (
      !google_sql_database_instance.clinical[0].settings[0].ip_configuration[0].ipv4_enabled &&
      google_sql_database_instance.clinical[0].settings[0].backup_configuration[0].point_in_time_recovery_enabled
    )
    error_message = "An enabled clinical database must be private and have PITR enabled."
  }

  assert {
    condition     = google_cloud_run_v2_service.clinical[0].default_uri_disabled && google_cloud_run_v2_service.clinical[0].ingress == "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
    error_message = "Clinical traffic must use the load balancer rather than a direct Cloud Run URL."
  }

  assert {
    condition     = anytrue([for rule in google_compute_security_policy.clinical[0].rule : rule.priority == 100 && rule.action == "deny(403)"])
    error_message = "The rehearsal edge must reject requests outside the tester CIDRs."
  }
}

run "reject_public_zonal" {
  command = plan

  variables {
    sql_availability     = "ZONAL"
    allow_public_traffic = true
  }

  expect_failures = [terraform_data.release_inputs]
}
