variable "billing_account_id" {
  type        = string
  default     = ""
  description = "Optional billing account ID for a project-scoped budget."
}

variable "monthly_budget_usd" {
  type        = number
  default     = 0
  description = "Optional whole-dollar USD budget alert threshold. A budget does not cap spending."

  validation {
    condition     = var.monthly_budget_usd >= 0 && floor(var.monthly_budget_usd) == var.monthly_budget_usd
    error_message = "Use a nonnegative whole-dollar USD amount."
  }
}

resource "terraform_data" "release_inputs" {
  lifecycle {
    precondition {
      condition     = !var.deploy_revision || var.deploy_database
      error_message = "Enable the managed PostgreSQL database for a scheduled rehearsal before deploying the clinical service."
    }
    precondition {
      condition     = !var.deploy_split_web || (var.deploy_revision && var.migration_secret_version != "")
      error_message = "The split web and API require an enabled application revision and configured migration job."
    }
    precondition {
      condition     = !var.enable_native || var.deploy_split_web
      error_message = "Enable the separate web and API before opening native sign-in."
    }
    precondition {
      condition     = !var.deploy_edge || var.deploy_revision
      error_message = "Enable the application revision before attaching the clinical edge."
    }
    precondition {
      condition     = !var.allow_public_traffic || (var.deploy_edge && var.sql_availability == "REGIONAL")
      error_message = "Public clinical traffic requires the edge and a regional database."
    }
    precondition {
      condition     = var.monthly_budget_usd == 0 || var.billing_account_id != ""
      error_message = "Provide the approved billing account to configure a project budget."
    }
  }
}

data "google_project" "budget" {
  count      = var.monthly_budget_usd > 0 ? 1 : 0
  project_id = var.project_id
}

resource "google_project_service" "budget_api" {
  count              = var.monthly_budget_usd > 0 ? 1 : 0
  service            = "billingbudgets.googleapis.com"
  disable_on_destroy = false
}

resource "google_billing_budget" "clinical" {
  count           = var.monthly_budget_usd > 0 ? 1 : 0
  billing_account = var.billing_account_id
  display_name    = "${var.name} monthly"

  budget_filter {
    projects = ["projects/${data.google_project.budget[0].number}"]
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(var.monthly_budget_usd)
    }
  }

  dynamic "threshold_rules" {
    for_each = [0.5, 0.8, 1]
    content {
      threshold_percent = threshold_rules.value
    }
  }

  depends_on = [google_project_service.budget_api]
}
