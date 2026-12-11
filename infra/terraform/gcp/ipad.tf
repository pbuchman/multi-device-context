# Optional iPad registration. In particular, do not change the browser key
# restrictions or activate a new API on any existing project by default.
locals {
  ipad_bundle_id = "com.multidevicecontext.ipad"
}

resource "google_apikeys_key" "ipad" {
  count        = var.enable_ipad_firebase_app ? 1 : 0
  provider     = google-beta
  project      = google_project.app.project_id
  name         = "mdc-ipad"
  display_name = "Multi Device Context iPad"
  restrictions {
    ios_key_restrictions { allowed_bundle_ids = [local.ipad_bundle_id] }
    api_targets { service = "identitytoolkit.googleapis.com" }
    api_targets { service = "securetoken.googleapis.com" }
    api_targets { service = "firestore.googleapis.com" }
  }
  depends_on = [google_identity_platform_config.app]
}

resource "google_firebase_apple_app" "ipad" {
  count           = var.enable_ipad_firebase_app ? 1 : 0
  provider        = google-beta
  project         = google_project.app.project_id
  display_name    = "Multi Device Context iPad"
  bundle_id       = local.ipad_bundle_id
  api_key_id      = google_apikeys_key.ipad[0].uid
  deletion_policy = "PREVENT"
  depends_on      = [google_identity_platform_config.app]
  lifecycle { prevent_destroy = true }
}
