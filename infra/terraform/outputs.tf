output "database_name" {
  value = var.deploy_database ? google_sql_database.clinical[0].name : null
}

output "cloud_sql_connection_name" {
  value = var.deploy_database ? google_sql_database_instance.clinical[0].connection_name : null
}

output "artifact_repository" {
  value = "${var.region}-docker.pkg.dev/${var.project_id}/${google_artifact_registry_repository.app.repository_id}"
}

output "build_source_bucket" {
  value = google_storage_bucket.build_source.name
}

output "build_service_account" {
  value = google_service_account.build.name
}

output "runtime_service_account" {
  value = google_service_account.runtime.email
}

output "cloud_run_service" {
  value = try(google_cloud_run_v2_service.clinical[0].name, null)
}

output "clinical_dns_a_record" {
  value = try({
    name  = var.clinical_hostname
    value = google_compute_global_address.clinical[0].address
  }, null)
}
