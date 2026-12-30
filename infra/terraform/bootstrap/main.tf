terraform {
  required_version = ">= 1.7.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.27.0"
    }
  }

  backend "local" {}
}

variable "project_id" {
  type        = string
  description = "Globally unique ID for the new EBA project."

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "Supply a valid Google Cloud project ID."
  }
}

variable "folder_id" {
  type        = string
  default     = null
  description = "Optional folder ID within the approved Google Cloud organization."
}

variable "organization_id" {
  type        = string
  default     = null
  description = "Optional organization ID for a project directly under that organization."
}

variable "billing_account_id" {
  type        = string
  default     = null
  description = "Approved billing account ID. Omit it to create only an unbilled project."

  validation {
    condition     = var.billing_account_id == null ? true : can(regex("^[A-Za-z0-9]{6}(-[A-Za-z0-9]{6}){2}$", var.billing_account_id))
    error_message = "Use a Google Cloud billing account ID in the form XXXXXX-XXXXXX-XXXXXX."
  }
}

variable "state_location" {
  type    = string
  default = "US"
}

provider "google" {
  project = var.project_id
}

resource "google_project" "clinical" {
  name            = "EBA Clinical"
  project_id      = var.project_id
  folder_id       = var.folder_id
  org_id          = var.organization_id
  billing_account = var.billing_account_id
  # The provider enables Compute Engine to remove the default network when
  # this is false. Project-only bootstrap must also work without billing.
  auto_create_network = true
  deletion_policy     = "PREVENT"

  lifecycle {
    ignore_changes = [auto_create_network]

    precondition {
      condition     = var.folder_id == null || var.organization_id == null
      error_message = "Set either a folder ID or an organization ID. Leave both unset to use the account's default project placement."
    }
  }
}

resource "google_project_service" "storage" {
  count = var.billing_account_id == null ? 0 : 1

  project            = google_project.clinical.project_id
  service            = "storage.googleapis.com"
  disable_on_destroy = false
}

resource "google_storage_bucket" "state" {
  count = var.billing_account_id == null ? 0 : 1

  project                     = google_project.clinical.project_id
  name                        = "${google_project.clinical.project_id}-terraform-state"
  location                    = var.state_location
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = false

  versioning {
    enabled = true
  }

  lifecycle {
    prevent_destroy = true
  }

  depends_on = [google_project_service.storage]
}

output "project_id" {
  value = google_project.clinical.project_id
}

output "state_bucket" {
  value = var.billing_account_id == null ? null : google_storage_bucket.state[0].name
}

moved {
  from = google_project_service.storage
  to   = google_project_service.storage[0]
}

moved {
  from = google_storage_bucket.state
  to   = google_storage_bucket.state[0]
}
