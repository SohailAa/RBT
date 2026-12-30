terraform {
  required_version = ">= 1.7.0"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 7.27.0"
    }
  }
}

variable "project_id" {
  type        = string
  description = "Globally unique ID for the new EBA project."
}

variable "folder_id" {
  type        = string
  description = "Numeric folder ID inside the authorized organization."
}

variable "billing_account_id" {
  type        = string
  description = "Approved Google Cloud billing account ID."
}

variable "state_location" {
  type    = string
  default = "US"
}

provider "google" {
  project = var.project_id
}

resource "google_project" "clinical" {
  name                = "EBA Clinical"
  project_id          = var.project_id
  folder_id           = var.folder_id
  billing_account     = var.billing_account_id
  auto_create_network = false
  deletion_policy     = "PREVENT"
}

resource "google_project_service" "storage" {
  project            = google_project.clinical.project_id
  service            = "storage.googleapis.com"
  disable_on_destroy = false
}

resource "google_storage_bucket" "state" {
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
  value = google_storage_bucket.state.name
}
