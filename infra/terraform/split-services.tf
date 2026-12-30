variable "deploy_split_web" {
  type        = bool
  default     = false
  description = "Run the web image independently and send the API and legacy story paths to the API service."
}

variable "web_image" {
  type        = string
  default     = ""
  description = "Immutable web image reference in the environment's Artifact Registry."
}

variable "enable_native" {
  type        = bool
  default     = false
  description = "Enable native device authentication after the clinical pilot is approved."
}

variable "prepare_split_migration" {
  type        = bool
  default     = false
  description = "Prepare the migration identity and secret before launching the API."
}

variable "migration_secret_version" {
  type        = string
  default     = ""
  description = "Numeric version of the private migration PostgreSQL connection secret."
}

variable "migration_role" {
  type        = string
  default     = "eba_runtime"
  description = "Existing limited PostgreSQL login to configure after migrations."
}

locals {
  migration_prepared = var.deploy_database && (var.prepare_split_migration || var.deploy_split_web)
  migration_enabled  = local.migration_prepared && var.migration_secret_version != ""
  split_enabled      = var.deploy_split_web && var.deploy_revision && var.deploy_database
}

resource "google_service_account" "web" {
  count        = local.split_enabled ? 1 : 0
  account_id   = "${var.name}-web"
  display_name = "EBA web runtime"
  depends_on   = [google_project_service.enabled]
}

resource "google_cloud_run_v2_service" "web" {
  count                = local.split_enabled ? 1 : 0
  name                 = "${var.name}-web"
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  default_uri_disabled = true
  invoker_iam_disabled = true
  deletion_protection  = true

  scaling {
    min_instance_count = 0
    max_instance_count = var.max_instances
  }

  template {
    service_account = google_service_account.web[0].email
    containers {
      name  = "web"
      image = var.web_image
      ports {
        container_port = 8080
      }
      resources {
        limits   = { cpu = "1", memory = "256Mi" }
        cpu_idle = true
      }
      startup_probe {
        http_get {
          path = "/web-healthz"
          port = 8080
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = startswith(var.web_image, "${var.region}-docker.pkg.dev/${var.project_id}/${var.name}/") && can(regex("@sha256:[0-9a-f]{64}$", var.web_image))
      error_message = "Pin the web image to a digest in the environment's Artifact Registry."
    }
  }
  depends_on = [google_project_service.enabled]
}

resource "google_compute_region_network_endpoint_group" "web" {
  count                 = local.edge_enabled && local.split_enabled ? 1 : 0
  name                  = "${var.name}-web-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.web[0].name
  }
}

resource "google_compute_backend_service" "web" {
  count                 = local.edge_enabled && local.split_enabled ? 1 : 0
  name                  = "${var.name}-web-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  protocol              = "HTTP"
  security_policy       = google_compute_security_policy.clinical[0].self_link
  enable_cdn            = false

  backend {
    group = google_compute_region_network_endpoint_group.web[0].id
  }
}

resource "google_service_account" "migration" {
  count        = local.migration_prepared ? 1 : 0
  account_id   = "${var.name}-migrate"
  display_name = "EBA PostgreSQL migration job"
  depends_on   = [google_project_service.enabled]
}

resource "google_secret_manager_secret" "migration_url" {
  count     = local.migration_prepared ? 1 : 0
  secret_id = "${var.name}-migration-database-url"
  replication {
    auto {}
  }
  depends_on = [google_project_service.enabled]
}

resource "google_secret_manager_secret_iam_member" "migration" {
  count     = local.migration_prepared ? 1 : 0
  secret_id = google_secret_manager_secret.migration_url[0].id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.migration[0].email}"
}

resource "google_project_iam_member" "migration_sql" {
  count   = local.migration_prepared ? 1 : 0
  project = var.project_id
  role    = "roles/cloudsql.client"
  member  = "serviceAccount:${google_service_account.migration[0].email}"
}

resource "google_cloud_run_v2_job" "migration" {
  count               = local.migration_enabled ? 1 : 0
  name                = "${var.name}-migrate"
  location            = var.region
  deletion_protection = true

  template {
    task_count  = 1
    parallelism = 1
    template {
      service_account       = google_service_account.migration[0].email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      max_retries           = 0
      timeout               = "900s"
      vpc_access {
        egress = "PRIVATE_RANGES_ONLY"
        network_interfaces {
          network    = google_compute_network.clinical.name
          subnetwork = google_compute_subnetwork.run.name
        }
      }
      containers {
        name    = "migrate"
        image   = var.app_image
        command = ["/bin/sh", "scripts/run-cloud-migration.sh"]
        env {
          name  = "EBA_SQL_CONNECTION_NAME"
          value = google_sql_database_instance.clinical[0].connection_name
        }
        env {
          name  = "EBA_POSTGRES_RUNTIME_ROLE"
          value = var.migration_role
        }
        env {
          name = "DATABASE_URL"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.migration_url[0].secret_id
              version = var.migration_secret_version
            }
          }
        }
      }
    }
  }
  lifecycle {
    precondition {
      condition     = can(regex("^[1-9][0-9]*$", var.migration_secret_version))
      error_message = "Supply a numeric Secret Manager version for the migration connection."
    }
  }
  depends_on = [google_secret_manager_secret_iam_member.migration, google_project_iam_member.migration_sql]
}

output "web_service" {
  value = try(google_cloud_run_v2_service.web[0].name, null)
}

output "migration_job" {
  value = try(google_cloud_run_v2_job.migration[0].name, null)
}
