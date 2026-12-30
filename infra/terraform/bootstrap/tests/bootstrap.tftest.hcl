mock_provider "google" {}

variables {
  project_id = "eba-bootstrap-test"
}

run "project_only" {
  command = plan

  assert {
    condition = (
      google_project.clinical.project_id == "eba-bootstrap-test" &&
      google_project.clinical.auto_create_network &&
      length(google_storage_bucket.state) == 0 &&
      length(google_project_service.storage) == 0
    )
    error_message = "Unbilled bootstrap must plan a project without a storage bucket or API enablement."
  }
}

run "bill_and_configure_state" {
  command = plan

  variables {
    billing_account_id = "000000-000000-000000"
    folder_id          = "1234567890"
  }

  assert {
    condition = (
      google_project.clinical.folder_id == "1234567890" &&
      google_storage_bucket.state[0].public_access_prevention == "enforced" &&
      google_storage_bucket.state[0].versioning[0].enabled
    )
    error_message = "A billed bootstrap must use the supplied folder and create a protected versioned state bucket."
  }
}

run "reject_multiple_parents" {
  command = plan

  variables {
    folder_id       = "1234567890"
    organization_id = "9876543210"
  }

  expect_failures = [google_project.clinical]
}
