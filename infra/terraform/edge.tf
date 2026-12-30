locals {
  edge_enabled = var.deploy_edge && var.deploy_revision && var.deploy_database

  rehearsal_denial = length(var.rehearsal_source_ranges) == 0 ? "true" : format(
    "!(%s)",
    join(" || ", [for cidr in var.rehearsal_source_ranges : "inIpRange(origin.ip, '${cidr}')"])
  )
}

resource "google_compute_region_network_endpoint_group" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name                  = "${var.name}-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"

  cloud_run {
    service = google_cloud_run_v2_service.clinical[0].name
  }
}

resource "google_compute_security_policy" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name = "${var.name}-edge"
  type = "CLOUD_ARMOR"

  dynamic "rule" {
    for_each = var.allow_public_traffic ? [] : [local.rehearsal_denial]
    content {
      priority = 100
      action   = "deny(403)"

      match {
        expr {
          expression = rule.value
        }
      }
    }
  }

  rule {
    priority = 200
    action   = "throttle"

    match {
      expr {
        expression = "request.path == '/api/login' || request.path.startsWith('/api/auth/mfa/') || request.path.startsWith('/api/v1/native/')"
      }
    }

    rate_limit_options {
      conform_action = "allow"
      exceed_action  = "deny(429)"
      enforce_on_key = "IP"

      rate_limit_threshold {
        count        = 60
        interval_sec = 60
      }
    }
  }

  rule {
    priority = 2147483647
    action   = "allow"

    match {
      versioned_expr = "SRC_IPS_V1"
      config {
        src_ip_ranges = ["*"]
      }
    }
  }
}

resource "google_compute_backend_service" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name                  = "${var.name}-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  protocol              = "HTTP"
  security_policy       = google_compute_security_policy.clinical[0].self_link
  enable_cdn            = false

  custom_request_headers = ["X-EBA-Client-IP: {client_ip_address}"]

  backend {
    group = google_compute_region_network_endpoint_group.clinical[0].id
  }
}

resource "google_compute_url_map" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name            = "${var.name}-https"
  default_service = local.split_enabled ? google_compute_backend_service.web[0].id : google_compute_backend_service.clinical[0].id

  dynamic "host_rule" {
    for_each = local.split_enabled ? [1] : []
    content {
      hosts        = [var.clinical_hostname]
      path_matcher = "clinical"
    }
  }

  dynamic "path_matcher" {
    for_each = local.split_enabled ? [1] : []
    content {
      name            = "clinical"
      default_service = google_compute_backend_service.web[0].id
      route_rules {
        priority = 10
        service  = google_compute_backend_service.clinical[0].id
        match_rules { full_path_match = "/api" }
        match_rules { prefix_match = "/api/" }
        match_rules { full_path_match = "/s" }
        match_rules { prefix_match = "/s/" }
      }
      route_rules {
        priority = 100
        service  = google_compute_backend_service.web[0].id
        match_rules { prefix_match = "/" }
        header_action {
          request_headers_to_remove = ["Cookie", "Authorization"]
        }
      }
    }
  }
}

resource "google_compute_managed_ssl_certificate" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name = "${var.name}-cert"
  managed {
    domains = [var.clinical_hostname]
  }
}

resource "google_compute_ssl_policy" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name            = "${var.name}-tls"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
}

resource "google_compute_target_https_proxy" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name             = "${var.name}-https"
  url_map          = google_compute_url_map.clinical[0].id
  ssl_policy       = google_compute_ssl_policy.clinical[0].id
  ssl_certificates = [google_compute_managed_ssl_certificate.clinical[0].id]
}

resource "google_compute_global_address" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name = "${var.name}-https"
}

resource "google_compute_global_forwarding_rule" "clinical" {
  count = local.edge_enabled ? 1 : 0

  name                  = "${var.name}-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_address            = google_compute_global_address.clinical[0].address
  target                = google_compute_target_https_proxy.clinical[0].id
  port_range            = "443"
}
