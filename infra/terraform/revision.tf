locals {
  app_environment = {
    NODE_ENV                     = "production"
    EBA_PRODUCTION_MODE          = "1"
    EBA_DISABLE_NETWORK_FIREBASE = "1"
    TRUST_PROXY                  = "1"
    EBA_TRUST_EDGE_IP_HEADER     = "1"
    PG_POOL_MAX                  = "3"
    APP_BASE_URL                 = "https://${var.clinical_hostname}"
    EBA_SUPER_ADMIN_EMAIL        = var.super_admin_email
    EBA_ENABLE_NATIVE            = var.enable_native ? "1" : "0"
  }
}

resource "google_cloud_run_v2_service" "clinical" {
  count = var.deploy_revision && var.deploy_database ? 1 : 0

  name                 = var.name
  location             = var.region
  ingress              = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  default_uri_disabled = true
  invoker_iam_disabled = true
  deletion_protection  = true

  scaling {
    min_instance_count = var.warm_instances
    max_instance_count = var.max_instances
  }

  template {
    service_account                  = google_service_account.runtime.email
    execution_environment            = "EXECUTION_ENVIRONMENT_GEN2"
    max_instance_request_concurrency = 4
    timeout                          = "60s"

    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.clinical.name
        subnetwork = google_compute_subnetwork.run.name
      }
    }

    containers {
      name       = "app"
      image      = var.app_image
      depends_on = ["cloud-sql-proxy"]

      ports {
        container_port = 8080
      }

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle = true
      }

      startup_probe {
        failure_threshold = 30
        period_seconds    = 5
        timeout_seconds   = 3
        http_get {
          path = "/api/health"
          port = 8080
        }
      }

      dynamic "env" {
        for_each = local.app_environment
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = google_secret_manager_secret.app
        content {
          name = env.key
          value_source {
            secret_key_ref {
              secret  = env.value.secret_id
              version = lookup(var.secret_versions, env.key, "")
            }
          }
        }
      }
    }

    containers {
      name  = "cloud-sql-proxy"
      image = var.proxy_image
      args = [
        "--private-ip",
        "--port=5432",
        "--health-check",
        "--http-address=0.0.0.0",
        "--http-port=9090",
        google_sql_database_instance.clinical[0].connection_name,
      ]

      resources {
        limits = {
          cpu    = "1"
          memory = "256Mi"
        }
        cpu_idle = true
      }

      startup_probe {
        failure_threshold = 30
        period_seconds    = 2
        timeout_seconds   = 1
        http_get {
          path = "/readiness"
          port = 9090
        }
      }
    }
  }

  dynamic "traffic" {
    for_each = var.traffic_revision == "" ? [] : [var.traffic_revision]
    content {
      type     = "TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION"
      revision = traffic.value
      percent  = 100
    }
  }

  lifecycle {
    precondition {
      condition = (
        startswith(var.app_image, "${var.region}-docker.pkg.dev/${var.project_id}/${var.name}/") &&
        can(regex("@sha256:[0-9a-f]{64}$", var.app_image))
      )
      error_message = "Pin the EBA image to a digest in the clinical Artifact Registry repository."
    }
    precondition {
      condition     = can(regex("^gcr\\.io/cloud-sql-connectors/cloud-sql-proxy@sha256:[0-9a-f]{64}$", var.proxy_image))
      error_message = "Pin the official Cloud SQL Auth Proxy image to a digest."
    }
    precondition {
      condition     = can(regex("^[^ @]+@[^ @]+\\.[^ @]+$", var.super_admin_email))
      error_message = "Supply the approved bootstrap administrator email."
    }
    precondition {
      condition = alltrue([
        for key in keys(local.app_secrets) :
        can(regex("^[1-9][0-9]*$", lookup(var.secret_versions, key, "")))
      ])
      error_message = "Supply a numeric Secret Manager version for each application secret."
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.runtime, google_project_iam_member.runtime_sql]
}
