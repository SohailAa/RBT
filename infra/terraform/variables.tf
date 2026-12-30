variable "project_id" {
  type        = string
  description = "Dedicated EBA Google Cloud project ID."

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,28}[a-z0-9]$", var.project_id))
    error_message = "Supply a valid Google Cloud project ID."
  }
}

variable "region" {
  type    = string
  default = "us-central1"
}

variable "name" {
  type    = string
  default = "eba-clinical"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name))
    error_message = "Use a resource prefix of 3–20 lowercase letters, digits, or hyphens."
  }
}

variable "run_subnet_cidr" {
  type    = string
  default = "10.108.0.0/24"
}

variable "deploy_database" {
  type        = bool
  default     = false
  description = "Provision a billable Cloud SQL instance for an approved rehearsal or clinical launch."
}

variable "sql_tier" {
  type    = string
  default = "db-custom-1-3840"
}

variable "sql_availability" {
  type        = string
  default     = "REGIONAL"
  description = "Use regional HA for clinical production. A zonal database is an option for synthetic rehearsal."

  validation {
    condition     = contains(["ZONAL", "REGIONAL"], var.sql_availability)
    error_message = "Use ZONAL or REGIONAL."
  }
}

variable "clinical_hostname" {
  type        = string
  description = "Clinical DNS hostname without a scheme."

  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.clinical_hostname))
    error_message = "Supply a DNS hostname, for example app.example.com."
  }
}

variable "deploy_revision" {
  type    = bool
  default = false
}

variable "app_image" {
  type        = string
  default     = ""
  description = "Artifact Registry image pinned by sha256 digest."
}

variable "proxy_image" {
  type        = string
  default     = ""
  description = "Official Cloud SQL Auth Proxy image pinned by sha256 digest."
}

variable "super_admin_email" {
  type    = string
  default = ""
}

variable "secret_versions" {
  type        = map(string)
  default     = {}
  description = "Enabled version numbers in Secret Manager. Supply version identifiers only."
}

variable "warm_instances" {
  type    = number
  default = 0
}

variable "max_instances" {
  type    = number
  default = 4
}

variable "traffic_revision" {
  type        = string
  default     = ""
  description = "Known-good revision to keep serving while Terraform creates a candidate revision."
}

variable "deploy_edge" {
  type    = bool
  default = false
}

variable "allow_public_traffic" {
  type        = bool
  default     = false
  description = "Open the clinical edge after the launch review. The app still requires authentication."
}

variable "rehearsal_source_ranges" {
  type        = list(string)
  default     = []
  description = "Up to four approved public CIDR ranges used during synthetic testing."

  validation {
    condition = length(var.rehearsal_source_ranges) <= 4 && alltrue([
      for cidr in var.rehearsal_source_ranges :
      can(cidrhost(cidr, 0)) && !endswith(cidr, "/0")
    ])
    error_message = "Set up to four valid tester CIDR ranges. An unrestricted /0 is not permitted here."
  }
}

variable "audit_alert_email" {
  type        = string
  default     = ""
  description = "Optional monitored operations mailbox for audit-write-failure notifications."
}
