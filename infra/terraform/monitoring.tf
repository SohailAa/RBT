resource "google_logging_metric" "audit_write_failure" {
  name        = "${var.name}-audit-write-failure"
  description = "EBA could not persist an application audit event."
  filter      = "resource.type=\"cloud_run_revision\" AND resource.labels.service_name=\"${var.name}\" AND jsonPayload.event=\"EBA_AUDIT_WRITE_FAILED\""

  metric_descriptor {
    metric_kind = "DELTA"
    value_type  = "INT64"
  }

  depends_on = [google_project_service.enabled]
}

resource "google_monitoring_notification_channel" "audit" {
  count = var.audit_alert_email == "" ? 0 : 1

  display_name = "${var.name} operations email"
  type         = "email"
  labels = {
    email_address = var.audit_alert_email
  }

  depends_on = [google_project_service.enabled]
}

resource "google_monitoring_alert_policy" "audit" {
  count = var.audit_alert_email == "" ? 0 : 1

  display_name          = "${var.name} audit insert failed"
  combiner              = "OR"
  notification_channels = [google_monitoring_notification_channel.audit[0].name]

  conditions {
    display_name = "Application audit write failed"

    condition_threshold {
      filter          = "resource.type = \"cloud_run_revision\" AND metric.type = \"logging.googleapis.com/user/${google_logging_metric.audit_write_failure.name}\""
      comparison      = "COMPARISON_GT"
      threshold_value = 0
      duration        = "0s"

      aggregations {
        alignment_period   = "60s"
        per_series_aligner = "ALIGN_SUM"
      }
    }
  }
}
