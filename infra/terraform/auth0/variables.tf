variable "app_origin" {
  type        = string
  description = "Exact public HTTPS application origin, without a trailing slash."
  validation {
    condition     = can(regex("^https://[a-z0-9]([a-z0-9.-]*[a-z0-9])?$", var.app_origin))
    error_message = "app_origin must be an HTTPS hostname with no path, credentials, port or query."
  }
}


variable "android_auth0_domain" {
  type        = string
  description = "Existing public Auth0 domain for the private Android callback; null leaves desktop-only provisioning unchanged."
  default     = null
  validation {
    condition     = var.android_auth0_domain == null ? true : can(regex("^[a-zA-Z0-9][a-zA-Z0-9.-]+$", var.android_auth0_domain))
    error_message = "Use the Auth0 hostname without scheme or path."
  }
}

variable "ipad_auth0_domain" {
  type        = string
  description = "Exact lower-case HTTPS issuer hostname for the approved iPad client. Null provisions nothing for iPad."
  default     = null
  validation {
    condition = var.ipad_auth0_domain == null ? true : (
      length(var.ipad_auth0_domain) <= 253 &&
      can(regex("^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$", var.ipad_auth0_domain))
    )
    error_message = "Use the canonical issuer hostname without scheme, wildcard, path, port or trailing dot."
  }
}
